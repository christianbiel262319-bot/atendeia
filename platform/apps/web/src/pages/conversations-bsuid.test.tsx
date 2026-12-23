import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConversationsPage } from "./conversations-page";

function renderInbox(inReview: boolean) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const item = {
    id: "x1", status: "OPEN", updatedAt: "2026-12-20T12:00:00Z", messages: [],
    contact: { id: "c1", displayName: null, phoneE164: null, tags: [], whatsappIdentityReview: inReview },
  };
  client.setQueryData(["conversations", ""], [item]);
  client.setQueryData(["conversation", item.id], item);
  return renderToStaticMarkup(<QueryClientProvider client={client}><ConversationsPage /></QueryClientProvider>);
}

describe("caixa de entrada com número ausente", () => {
  it("aceita resposta humana mesmo sem um telefone visível", () => {
    const html = renderInbox(false);
    expect(html).toContain("Telefone não informado");
    expect(html).toContain("Enviar mensagem");
    expect(html).not.toContain("+55");
  });
  it("troca o formulário por um aviso se o vínculo entrou em revisão", () => {
    const html = renderInbox(true);
    expect(html).toContain("Envio suspenso");
    expect(html).not.toContain("Enviar mensagem");
    expect(html).not.toContain("<textarea");
  });
});
