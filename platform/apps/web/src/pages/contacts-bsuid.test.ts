import { describe, expect, it } from "vitest";
import { contactFormSchema, syncedContactFormSchema, contactUpdate } from "./contacts-page";

describe("contato do WhatsApp sem número", () => {
  const values = { displayName: "", phoneE164: "", tags: "retorno, vip", email: "" };
  it("permite editar tags sem inventar telefone ou exigir nome", () => {
    const parsed = syncedContactFormSchema.parse(values);
    expect(contactUpdate(parsed, true)).toEqual({ displayName: null, email: null, tags: ["retorno", "vip"] });
  });
  it("omite o telefone sincronizado mesmo se o campo for adulterado", () => {
    expect(contactUpdate({ ...values, phoneE164: "+5511111111111" }, true)).not.toHaveProperty("phoneE164");
  });
  it("mantém a validação de cadastro e edição manuais", () => {
    const manual = { ...values, displayName: "Exemplo" };
    expect(contactFormSchema.safeParse(manual).success).toBe(false);
    const parsed = contactFormSchema.parse({ ...manual, phoneE164: "+5511111111111" });
    expect(contactUpdate(parsed, false)).toHaveProperty("phoneE164", parsed.phoneE164);
  });
});
