import { sendJsonResponse } from '../utilFunctions.mjs';

/**
 * If AI_ASSISTANT_API_KEY is set, require X-AI-Assistant-Key or Authorization: Bearer <key>.
 * If unset, the route is not protected by this key (still require OPENAI_API_KEY in the handler).
 */
export function aiAssistantKeyMiddleware(req, res, next) {
    const key = process.env.AI_ASSISTANT_API_KEY;
    if (!key) {
        return next();
    }
    const auth = req.headers.authorization;
    const bearer = auth && /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : null;
    const sent = req.headers['x-ai-assistant-key'] || bearer;
    if (sent !== key) {
        return sendJsonResponse(res, false, 401, 'Invalid or missing AI assistant API key', []);
    }
    next();
}
