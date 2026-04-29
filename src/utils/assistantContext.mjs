import databaseManager from './database.mjs';
import { getRestaurantConfig, getSlotStartsUtcForDate, SLOT_DURATION_MINUTES } from './reservationSlots.mjs';

function boardIsFree(row) {
    return String(row?.status ?? '')
        .trim()
        .toLowerCase() === 'free';
}

export async function getRestaurantInfoData() {
    const cfg = getRestaurantConfig();
    return {
        name: 'Restaurant',
        description:
            "We serve lunch and dinner. Ask the assistant about today's availability or dietary options.",
        ...cfg,
    };
}

export async function getAvailabilityPayload(date, partySize) {
    const partySizeClamped = Math.min(20, Math.max(1, parseInt(String(partySize || '2'), 10) || 2));
    const knex = await databaseManager.getKnex();
    const boards = await knex('boards').orderBy('id', 'asc').select('id', 'number', 'status');

    const freeIds = boards.filter(boardIsFree).map((b) => b.id);

    const slotStarts = getSlotStartsUtcForDate(date);
    const ms = SLOT_DURATION_MINUTES * 60 * 1000;

    const slots = slotStarts.map((startsAt) => {
        const endsAt = new Date(startsAt.getTime() + ms);
        return {
            starts_at: startsAt.toISOString(),
            ends_at: endsAt.toISOString(),
            available_table_ids: [...freeIds],
            available: freeIds.length > 0,
        };
    });

    return {
        date,
        party_size: partySizeClamped,
        tables: boards.map((b) => ({
            id: b.id,
            number: b.number,
            status: b.status,
            label:
                b.number != null && String(b.number).trim()
                    ? `Masa ${String(b.number).trim()}`
                    : `Masa ${b.id}`,
        })),
        slots,
    };
}

export function extractDateFromText(text) {
    const m = text && text.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    return m ? m[1] : null;
}

export function extractPartySizeFromText(text) {
    if (!text) return 2;
    const m = text.match(/\b(\d{1,2})\s*(people|guests|persons|persoane)?\b/i);
    if (m) {
        const n = parseInt(m[1], 10);
        if (n >= 1 && n <= 20) return n;
    }
    return 2;
}
