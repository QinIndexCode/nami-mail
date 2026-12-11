import type { FastifyInstance } from "fastify";
import type { RuntimeContext } from "../types.js";
import { messageRowById } from "../message-queries.js";
import { messageRow } from "../message-wire.js";
import { isCurrentVerificationMailNotice } from "../verification-mail-notices.js";
import { ROUTE_ERROR_CODES } from "./error-codes.js";

export function registerMessageDetailRoute(app: FastifyInstance, context: RuntimeContext): void {
  app.get<{ Params: { id: string }; Querystring: { noticeMailbox?: string; noticeUid?: string; noticeUidValidity?: string; noticeIncarnation?: string } }>("/api/messages/:id", async (request, reply) => {
    const row = messageRowById(context.db, request.params.id);
    if (!row) return reply.code(404).send({ ok: false, code: ROUTE_ERROR_CODES.not_found, message: "邮件不存在。" });
    if (request.query.noticeMailbox !== undefined || request.query.noticeUid !== undefined || request.query.noticeUidValidity !== undefined || request.query.noticeIncarnation !== undefined) {
      if (!isCurrentVerificationMailNotice(context.db, row, request.query)) return reply.code(404).send({ ok: false, code: ROUTE_ERROR_CODES.not_found, message: "邮件位置已变化，请刷新通知。" });
    }
    return messageRow(row, context.masterKey);
  });
}
