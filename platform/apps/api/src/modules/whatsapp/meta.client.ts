import { metaDestination } from "./whatsapp-identity.js";
import { env } from "../../config/env.js";
import { AppError } from "../../core/errors/app-error.js";

type GraphError = { error?: { message?: string; code?: number; error_subcode?: number } };

export class MetaWhatsAppClient {
  async inspectPhoneNumber(phoneNumberId: string, accessToken: string) {
    const url = new URL(`https://graph.facebook.com/${env.META_GRAPH_API_VERSION}/${encodeURIComponent(phoneNumberId)}`);
    url.searchParams.set("fields", "display_phone_number,verified_name");
    return this.request<{ id: string; display_phone_number?: string; verified_name?: string }>(url, accessToken);
  }

  async assertPhoneInBusinessAccount(phoneNumberId: string, businessAccountId: string, accessToken: string): Promise<void> {
    // Never follow the provider's paging URL (it can include a token).
    // Rebuild the same trusted endpoint with the opaque cursor instead.
    const seen = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const url = new URL(`https://graph.facebook.com/${env.META_GRAPH_API_VERSION}/${encodeURIComponent(businessAccountId)}/phone_numbers`);
      url.searchParams.set("fields", "id");
      url.searchParams.set("limit", "100");
      if (after) url.searchParams.set("after", after);
      const result = await this.request<{ data?: Array<{ id?: string }>; paging?: { next?: string; cursors?: { after?: string } } }>(url, accessToken);
      if (Array.isArray(result.data) && result.data.some(item => item?.id === phoneNumberId)) return;
      const cursor = result.paging?.cursors?.after;
      if (!result.paging?.next || typeof cursor !== "string" || !cursor || seen.has(cursor)) break;
      seen.add(cursor);
      after = cursor;
    }
    throw new AppError(409, "META_NUMBER_WABA_MISMATCH", "Não foi possível confirmar o número na conta comercial informada");
  }

  async sendText(input: { phoneNumberId: string; accessToken: string; to: string; body: string }) {
    const url = new URL(`https://graph.facebook.com/${env.META_GRAPH_API_VERSION}/${encodeURIComponent(input.phoneNumberId)}/messages`);
    return this.request<{ messaging_product: "whatsapp"; messages: Array<{ id: string }> }>(
      url,
      input.accessToken,
      {
        method: "POST",
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          ...metaDestination(input.to),
          type: "text",
          text: { preview_url: false, body: input.body },
        }),
      },
    );
  }

  private async request<T>(url: URL, accessToken: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(url, {
      ...init,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${accessToken}`,
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
    const payload = (await response.json().catch(() => ({}))) as T & GraphError | null;
    if (!response.ok || !payload || typeof payload !== "object" || payload.error) {
      throw new AppError(
        502,
        "META_API_ERROR",
        "A Meta recusou a conexão. Verifique o número e as permissões do token.",
        { providerCode: payload?.error?.code, providerSubcode: payload?.error?.error_subcode },
      );
    }
    return payload;
  }
}
