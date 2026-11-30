const required = [
  "CLOUDINARY_PERMISSION_CLOUD_NAME",
  "CLOUDINARY_PERMISSION_ADMIN_KEY",
  "CLOUDINARY_PERMISSION_ADMIN_SECRET",
  "CLOUDINARY_PERMISSION_TEST_KEY"
];

let etapa = "VALIDACAO";

async function main() {
  if (
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.GITHUB_REPOSITORY !== "christianbiel262319-bot/atendeia" ||
    process.env.GITHUB_REF !== "refs/heads/test/cloudinary-real-20261031"
  ) throw new Error("Ambiente nao autorizado");

  if (required.some(name => !process.env[name]))
    throw new Error("Configuracao incompleta");

  const cloud = process.env.CLOUDINARY_PERMISSION_CLOUD_NAME;
  const key = process.env.CLOUDINARY_PERMISSION_ADMIN_KEY;
  const secret = process.env.CLOUDINARY_PERMISSION_ADMIN_SECRET;
  const testKey = process.env.CLOUDINARY_PERMISSION_TEST_KEY;
  if (key === testKey) throw new Error("Chaves nao podem ser iguais");

  const base = "https://api.cloudinary.com/v1_1/" + encodeURIComponent(cloud);
  const authorization = "Basic " + Buffer.from(key + ":" + secret).toString("base64");

  async function read(path) {
    const response = await fetch(base + path, {
      method: "GET",
      headers: { Authorization: authorization },
      signal: AbortSignal.timeout(20000)
    });
    if (!response.ok) {
      console.error("DIAGNOSTICO_HTTP:", response.status);
      throw new Error("Consulta recusada");
    }
    return response.json();
  }

  etapa = "LISTAR_PASTAS";
  const folders = await read("/folders?max_results=500");

  const rootItems = Array.isArray(folders.folders) ? folders.folders : [];
  const norm = value => typeof value === "string"
    ? value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim()
    : "";
  const target = norm("atendeia-homologação");
  console.log("COM_CAMINHO:", rootItems.filter(f => typeof f.path === "string").length);
  console.log("COM_NOME:", rootItems.filter(f => typeof f.name === "string").length);
  console.log("CAMINHO_NORMALIZADO:", rootItems.filter(f => norm(f.path) === target).length);
  console.log("NOME_NORMALIZADO:", rootItems.filter(f => norm(f.name) === target).length);
  console.log("COM_IDENTIFICADOR:", rootItems.filter(f => typeof f.external_id === "string").length);
  const matches = (folders.folders || []).filter(
    item => norm(item.path) === target
  );

  console.log("PASTAS_RAIZ:", Array.isArray(folders.folders) ? folders.folders.length : "FORMATO_INVALIDO");
  console.log("CAMINHO_VALIDADO_NORMALIZADO:", matches.length === 1 ? "SIM" : "NAO");
  console.log("IDENTIFICADOR:", matches.length === 1 && typeof matches[0].external_id === "string" ? "DISPONIVEL" : "AUSENTE");
  console.log("MAIS_PAGINAS:", folders.next_cursor ? "SIM" : "NAO");
  if (matches.length !== 1 || !matches[0].external_id) {
    console.error("DIAGNOSTICO: PASTA_NAO_CONFIRMADA");
    throw new Error("Pasta exclusiva nao confirmada");
  }

  etapa = "LER_PERMISSOES";
  const permissions = await read(
    "/folder_operations/invite/" + encodeURIComponent(matches[0].external_id)
  );
  if (!Array.isArray(permissions.shared_with)) {
    console.error("DIAGNOSTICO: FORMATO_INESPERADO");
    throw new Error("Formato de permissoes inesperado");
  }

  const matchesKey = permissions.shared_with.filter(
    item => item.type === "apiKey" && item.id === testKey
  );
  const manager = matchesKey.some(item =>
    Array.isArray(item.roles) &&
    item.roles.some(role => role.id === "cld::role::folder::manager")
  );

  console.log("Pasta de homologacao: CONFIRMADA");
  console.log("Chave de testes com acesso direto:", matchesKey.length ? "SIM" : "NAO");
  console.log("Funcao Manager atribuida:", manager ? "SIM" : "NAO");
  console.log("Consulta somente leitura concluida");
}

main().catch(() => {
  console.error("Falha na etapa:", etapa, "- nenhuma alteracao efetuada.");
  process.exitCode = 1;
});
