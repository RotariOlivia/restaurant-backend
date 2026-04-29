/**
 * Asistentul citește mesele din tabelul `boards` (Neon / același Knex ca aplicația).
 * Disponibilitatea reflectă coloana `boards.status` (free / reserved).
 */
import { Router } from 'express';
import fetch from 'node-fetch';
import db from '../utils/database.mjs';
import { sendJsonResponse } from '../utils/utilFunctions.mjs';
import { getRestaurantConfig, SLOT_DURATION_MINUTES } from '../utils/reservationSlots.mjs';
import { aiAssistantKeyMiddleware } from '../utils/middlewares/aiAssistantKeyMiddleware.mjs';

const router = Router();

router.get('/ping', (_req, res) => {
    res.json({ ok: true, service: 'ai-assistant' });
});

function getReservationPhone() {
    return (process.env.RESTAURANT_RESERVATION_PHONE || process.env.RESTAURANT_PHONE || '').trim();
}

function getBookingCtaFooter() {
    const phone = (process.env.RESTAURANT_PHONE ?? '').trim();
    const display = phone || 'X';
    return `Vă rugăm să sunați la numărul de telefon ${display}.`;
}

/** Detectează host-ul din `DATABASE_URL` fără a loga secretul. */
function resolveDatabaseSource() {
    const raw = process.env.DATABASE_URL || '';
    const u = raw.toLowerCase();
    if (u.includes('neon.tech')) {
        return { provider: 'neon', labelRo: 'Neon PostgreSQL' };
    }
    if (u.startsWith('postgres://') || u.startsWith('postgresql://')) {
        return { provider: 'postgresql', labelRo: 'PostgreSQL' };
    }
    return { provider: 'unknown', labelRo: 'baza de date configurată' };
}

/** Elimină duplicate după `id` (aceeași masă nu apare de două ori). */
function dedupeTablesById(rows) {
    const seen = new Set();
    const out = [];
    for (const row of rows) {
        if (row == null || row.id === undefined || row.id === null) continue;
        const key = String(row.id);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(row);
    }
    return out;
}

function boardStatusNormalized(row) {
    return String(row?.status ?? '')
        .trim()
        .toLowerCase();
}

function tableDisplayName(row) {
    const num = row.number != null && String(row.number).trim() ? String(row.number).trim() : '';
    return num ? `Masa ${num}` : `Masa ${row.id}`;
}

function boardNumberForMatch(row) {
    const n = row.number != null && String(row.number).trim() !== '' ? Number(row.number) : null;
    return Number.isFinite(n) ? n : null;
}

/** Clientul pare să ceară o rezervare la masă (fără a prinde orice „vreau”). */
function hasReservationIntent(text) {
    const s = String(text || '');
    const low = s.toLowerCase();
    if (/\b(rezerv|rezervare|rezerva)\b/i.test(low)) return true;
    if (/\bmasa\s*(?:nr\.?|num[aă]rul?)?\s*\d{1,3}\b/i.test(s)) return true;
    if (/\b(?:la|pentru)\s+masa\s+\d{1,3}\b/i.test(low)) return true;
    if (/\b(vreau|doresc|aș\s+dori|as\s+dori)\b[\s\S]{0,40}\bmasa\b/i.test(low)) return true;
    if (/\bmasa\b[\s\S]{0,40}\b(vreau|doresc|rezerv)\b/i.test(low)) return true;
    return false;
}

/** Extrage un număr de masă menționat explicit (ex. „masa 5”, „la masa nr 2”). */
function extractMentionedTableNumber(text) {
    const s = String(text || '');
    const patterns = [
        /\bmasa\s*(?:nr\.?|num[aă]rul?|n[oô]?\s*)?\s*#?\s*(\d{1,3})\b/i,
        /\b(?:la|pentru)\s+masa\s*#?\s*(\d{1,3})\b/i,
        /\b(?:num[aă]rul|nr\.?)\s*(\d{1,3})\s+(?:de\s+)?masa\b/i,
        /\btable\s*#?\s*(\d{1,3})\b/i,
    ];
    for (const re of patterns) {
        const m = s.match(re);
        if (m) {
            const n = parseInt(m[1], 10);
            if (n >= 1 && n <= 999) return n;
        }
    }
    return null;
}

function findBoardByClientNumber(list, n) {
    if (n == null || !Number.isFinite(n)) return null;
    for (const t of list) {
        const id = Number(t.id);
        const bn = t.boardNumber != null && Number.isFinite(Number(t.boardNumber)) ? Number(t.boardNumber) : null;
        if (bn === n) return t;
        if (Number.isFinite(id) && id === n) return t;
    }
    return null;
}

/**
 * Intro amabilă când clientul își exprimă preferința pentru o masă.
 */
function buildWarmTablePreferenceIntro(userMessage, availability) {
    if (!hasReservationIntent(userMessage)) return '';

    const n = extractMentionedTableNumber(userMessage);
    const list = availability.availabilityByTable || [];

    if (n == null) {
        return (
            'Ne bucurăm nespus că ne-ați scris — suntem aici să vă ajutăm cu cea mai plăcută atitudine. ' +
            'Cu drag vă prezentăm mai jos situația meselor noastre.\n\n'
        );
    }

    const board = findBoardByClientNumber(list, n);
    const label = board?.name || `Masa ${n}`;

    if (!board) {
        return (
            `Vă mulțumim pentru încredere — am înțeles că vă interesează «${label}». ` +
            'Cu părere de rău nu regăsim exact acest număr în lista noastră de mese; vă invităm totuși, cu căldură, să priviți opțiunile de mai jos sau să ne sunați pentru o potrivire perfectă.\n\n'
        );
    }

    if (board.hasAvailableSlot) {
        return (
            `Ce alegere încântătoare — «${label}» este liberă acum și vă așteaptă cu brațele deschise (metaforic vorbind, desigur). ` +
            'Suntem încântați să vă fim alături; mai jos găsiți și celelalte mese disponibile, dacă doriți să comparați.\n\n'
        );
    }

    return (
        `Apreciem tare mult că v-ați gândit la «${label}» — din păcate, în acest moment este ocupată, ` +
        'însă nu vă descurajați: cu aceeași amabilitate vă propunem mai jos mese libere care v-ar putea încânta la fel de mult.\n\n'
    );
}

function appendReservationPhoneLine(body, phone) {
    const resolved = (phone != null && String(phone).trim()) || getReservationPhone();
    const line = resolved
        ? `Vă rugăm să sunați la numărul de telefon ${resolved}.`
        : getBookingCtaFooter();
    const base = (body || '').trim();
    if (!base) return line;
    return `${base}\n\n${line}`;
}

function tableBookingStatus(hasAvailableSlot) {
    return hasAvailableSlot
        ? { status: 'free', statusLabel: 'liberă', assistantTone: 'positive' }
        : { status: 'reserved', statusLabel: 'rezervată', assistantTone: 'negative' };
}

function getLlmConfig() {
    const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim();
    const apiToken = (process.env.CLOUDFLARE_API_TOKEN || '').trim();
    const model = (process.env.CLOUDFLARE_AI_MODEL || '@cf/meta/llama-3.1-8b-instruct').trim();
    const baseUrl = (process.env.CLOUDFLARE_API_BASE_URL || 'https://api.cloudflare.com/client/v4')
        .trim()
        .replace(/\/+$/, '');
    const timeoutMs = Number.isFinite(Number(process.env.CLOUDFLARE_AI_TIMEOUT_MS))
        ? Number(process.env.CLOUDFLARE_AI_TIMEOUT_MS)
        : 20000;
    const temperature = Number.isFinite(Number(process.env.CLOUDFLARE_AI_TEMPERATURE))
        ? Number(process.env.CLOUDFLARE_AI_TEMPERATURE)
        : 0.3;
    return { accountId, apiToken, model, baseUrl, timeoutMs, temperature };
}

function buildLlmSystemPrompt(availability) {
    const phone = availability.reservationPhone || '';
    const tables = (availability.availabilityByTable || []).map((t) => ({
        id: t.id,
        number: t.boardNumber,
        name: t.name,
        status: t.status,
        statusLabel: t.statusLabel,
        free: t.hasAvailableSlot,
    }));
    const dbSummary = {
        scenarioKey: availability.scenarioKey,
        summary: availability.summary,
        counts: availability.counts,
        restaurantHours: availability.restaurantHours,
        slotLengthMinutes: availability.slotLengthMinutes,
        reservationPhone: phone || null,
        tables,
    };

    return [
        'Ești asistentul de rezervări al unui restaurant. Răspunzi în limba română, politicos și clar.',
        'Folosește EXCLUSIV datele din contextul JSON de mai jos pentru disponibilitatea meselor.',
        'Nu inventa mese, intervale sau stări care nu apar în context.',
        'Dacă utilizatorul vrea rezervare, recomandă mese libere dacă există; dacă nu există mese libere, explică elegant indisponibilitatea.',
        'Fii concis (maxim 5-7 propoziții).',
        phone
            ? `Include la final propoziția exactă: "Vă rugăm să sunați la numărul de telefon ${phone}."`
            : 'Dacă nu există telefon în context, invită utilizatorul să sune la numărul afișat pe site.',
        'Context JSON:',
        JSON.stringify(dbSummary),
    ].join('\n');
}

async function generateLlmReply(userMessage, availability) {
    const { accountId, apiToken, model, baseUrl, timeoutMs, temperature } = getLlmConfig();
    if (!accountId) {
        throw new Error('CLOUDFLARE_ACCOUNT_ID is missing');
    }
    if (!apiToken) {
        throw new Error('CLOUDFLARE_API_TOKEN is missing');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const r = await fetch(`${baseUrl}/accounts/${accountId}/ai/run/${model}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${apiToken}`,
            },
            body: JSON.stringify({
                temperature,
                messages: [
                    { role: 'system', content: buildLlmSystemPrompt(availability) },
                    { role: 'user', content: userMessage },
                ],
            }),
            signal: controller.signal,
        });

        const payload = await r.json();
        if (!r.ok) {
            const errMsg = payload?.errors?.[0]?.message || `Workers AI request failed with status ${r.status}`;
            throw new Error(errMsg);
        }

        const text =
            payload?.result?.response ||
            payload?.result?.output_text ||
            payload?.result?.text ||
            (Array.isArray(payload?.result?.messages)
                ? payload.result.messages.find((m) => m?.role === 'assistant')?.content
                : null);
        if (!text || !String(text).trim()) {
            throw new Error('Model returned empty response');
        }

        return String(text).trim();
    } catch (error) {
        if (error?.name === 'AbortError') {
            throw new Error(`Workers AI request timed out after ${timeoutMs}ms`);
        }
        throw error;
    } finally {
        clearTimeout(timeout);
    }
}

/**
 * Răspuns din DB: dacă toate mesele sunt ocupate → mesaj negativ; dacă există cel puțin una liberă → listă doar mese libere.
 * `userMessage` — pentru ton amabil când clientul menționează o masă anume.
 */
function buildDeterministicAssistantReply(availability, userMessage = '') {
    const srcLabel = availability.databaseSource?.labelRo || 'baza de date';
    const warm = buildWarmTablePreferenceIntro(userMessage, availability);

    if (availability.scenarioKey === 'no_tables') {
        const body = `În ${srcLabel} nu există rânduri în tabelul boards (mesele restaurantului).`;
        return warm ? `${warm}${body}` : body;
    }

    const list = availability.availabilityByTable || [];
    const freeList = list.filter((t) => t.hasAvailableSlot);
    const total = list.length;

    if (availability.scenarioKey === 'all_occupied' || freeList.length === 0) {
        const masaWord = total === 1 ? 'masa' : 'toate mesele';
        const verb = total === 1 ? 'este' : 'sunt';
        const rezervat = total === 1 ? 'rezervată' : 'rezervate';
        const body =
            `Ne pare rău — nu avem mese libere în acest moment. ` +
            `Din ${srcLabel} (tabelul boards, coloana status), ${masaWord} ${verb} ${rezervat} ` +
            `(${total} ${total === 1 ? 'masă în' : 'mese în'} sistem; niciuna cu status «free»).`;
        return warm ? `${warm}${body}` : body;
    }

    const n = freeList.length;
    const lines = [
        `Avem ${n} ${n === 1 ? 'masă liberă' : 'mese libere'} (extras din ${srcLabel}, tabel boards, status «free»):`,
        '',
    ];
    for (const t of freeList) {
        const name = t.name || `Masa ${t.id}`;
        lines.push(`• id ${t.id}: ${name}`);
    }

    const body = lines.join('\n');
    return warm ? `${warm}${body}` : body;
}

async function getRestaurantAvailabilitySnapshot() {
    const databaseSource = resolveDatabaseSource();
    const knex = await db.getKnex();
    const { openLocal, closeLocal } = getRestaurantConfig();
    const reservationPhone = getReservationPhone();

    const rawTables = await knex('boards').orderBy('id', 'asc').select('id', 'number', 'status');

    const tables = dedupeTablesById(rawTables);

    if (!tables.length) {
        return {
            databaseSource,
            slotLengthMinutes: SLOT_DURATION_MINUTES,
            restaurantHours: {
                openLocal,
                closeLocal,
                note: `Program estimativ: ${openLocal}–${closeLocal} (local).`,
            },
            tables: [],
            availabilityByTable: [],
            counts: {
                totalTablesInDatabase: 0,
                tablesWithAvailableSlots: 0,
                tablesFullyBookedInWindow: 0,
            },
            responseTone: { overall: 'negative', reason: 'no_tables' },
            scenarioKey: 'no_tables',
            reservationPhone,
            statusPolicy: {
                boardStatusOccupied: ['reserved'],
                boardStatusFree: ['free'],
                note: 'Disponibilitatea provine din boards.status (PostgreSQL enum / text).',
            },
            summary: `0 mese în ${databaseSource.labelRo} pentru rezervări.`,
        };
    }

    const availabilityByTable = tables.map((table) => {
        const hasAvailable = boardStatusNormalized(table) === 'free';
        const st = tableBookingStatus(hasAvailable);
        return {
            id: table.id,
            boardNumber: boardNumberForMatch(table),
            name: tableDisplayName(table),
            hasAvailableSlot: hasAvailable,
            status: st.status,
            statusLabel: st.statusLabel,
            assistantTone: st.assistantTone,
        };
    });

    const withSlots = availabilityByTable.filter((t) => t.hasAvailableSlot);
    const withoutSlots = availabilityByTable.filter((t) => !t.hasAvailableSlot);
    const hasAnyFreeSlot = withSlots.length > 0;

    const responseTone = {
        overall: hasAnyFreeSlot ? 'positive' : 'negative',
        reason: hasAnyFreeSlot ? 'free_slots_exist' : 'no_free_slots_in_window',
    };

    const statusPolicy = {
        boardStatusOccupied: ['reserved'],
        boardStatusFree: ['free'],
        note: 'În tabelul boards, statusul «reserved» = masă ocupată; «free» = masă liberă.',
    };

    const counts = {
        totalTablesInDatabase: availabilityByTable.length,
        boardsRowsQueried: rawTables.length,
        distinctTableIdsAfterDedupe: tables.length,
        tablesWithAvailableSlots: withSlots.length,
        tablesFullyBookedInWindow: withoutSlots.length,
    };

    let summary;
    if (withSlots.length === 0) {
        summary = `[tone: negative] În ${databaseSource.labelRo} sunt ${counts.totalTablesInDatabase} mese (boards); toate au status reserved sau echivalent ocupat.`;
    } else {
        summary = `${counts.totalTablesInDatabase} mese în ${databaseSource.labelRo}. Libere: ${withSlots.map((x) => x.name).join(', ')}.`;
        if (withoutSlots.length) {
            summary += ` Rezervate: ${withoutSlots.map((d) => d.name).join(', ')}.`;
        }
    }

    return {
        databaseSource,
        slotLengthMinutes: SLOT_DURATION_MINUTES,
        restaurantHours: {
            openLocal,
            closeLocal,
            note: `Program estimativ: ${openLocal}–${closeLocal} (local).`,
        },
        responseTone,
        statusPolicy,
        scenarioKey: hasAnyFreeSlot ? 'has_availability' : 'all_occupied',
        reservationPhone,
        tableSourceStats: {
            rowsQueried: rawTables.length,
            afterDedupe: tables.length,
        },
        counts,
        tables: availabilityByTable.map((t) => ({
            id: t.id,
            boardNumber: t.boardNumber,
            name: t.name,
            hasAvailableSlot: t.hasAvailableSlot,
            status: t.status,
            statusLabel: t.statusLabel,
            assistantTone: t.assistantTone,
        })),
        availabilityByTable,
        summary,
    };
}

router.get('/chat', (req, res) => {
    res.status(200).json({
        success: true,
        message:
            'Folosiți POST cu header Content-Type: application/json și corp JSON, ex.: { "message": "..." }.',
        method: 'POST',
        path: '/api/ai/chat',
    });
});

router.post('/chat', aiAssistantKeyMiddleware, async (req, res) => {
    try {
        const { message: bodyMessage, messages: bodyMessages } = req.body || {};

        let userMessage = '';
        if (typeof bodyMessage === 'string' && bodyMessage.trim()) {
            userMessage = bodyMessage.trim();
        } else if (Array.isArray(bodyMessages) && bodyMessages.length) {
            const lastUser = [...bodyMessages].reverse().find((m) => m.role === 'user');
            userMessage =
                typeof lastUser?.content === 'string' ? lastUser.content.trim() : '';
        }

        if (!userMessage) {
            return sendJsonResponse(res, false, 400, 'Message is required', []);
        }

        const availability = await getRestaurantAvailabilitySnapshot();
        const phone = availability.reservationPhone;
        const reply = await generateLlmReply(userMessage, availability);

        return sendJsonResponse(res, true, 200, 'Assistant reply generated', {
            reply,
            databaseSource: availability.databaseSource,
            availabilitySummary: availability.summary,
            tableSourceStats: availability.tableSourceStats,
            counts: availability.counts,
            responseTone: availability.responseTone,
            scenarioKey: availability.scenarioKey,
            statusPolicy: availability.statusPolicy,
            slotLengthMinutes: availability.slotLengthMinutes,
            restaurantHours: availability.restaurantHours,
            reservationPhone: phone || null,
            availabilityByTable: availability.availabilityByTable.map((t) => ({
                id: t.id,
                boardNumber: t.boardNumber,
                name: t.name,
                hasAvailableSlot: t.hasAvailableSlot,
                status: t.status,
                statusLabel: t.statusLabel,
                assistantTone: t.assistantTone,
            })),
        });
    } catch (error) {
        console.error('Assistant chat error:', error);
        return sendJsonResponse(
            res,
            false,
            500,
            error.message || 'Could not generate assistant reply',
            []
        );
    }
});

export default router;
