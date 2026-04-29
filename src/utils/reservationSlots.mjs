/**
 * Sloturi de rezervare: oră deschidere/închidere locală și durată slot.
 * Offset-ul local→UTC se setează prin RESTAURANT_LOCAL_UTC_OFFSET_MINUTES (ex. 180 pentru EEST).
 */

function parseHm(s) {
    const [h, m] = String(s || '0:0').split(':').map((x) => parseInt(x, 10));
    return { h: Number.isFinite(h) ? h : 0, m: Number.isFinite(m) ? m : 0 };
}

export const SLOT_DURATION_MINUTES = parseInt(
    process.env.SLOT_DURATION_MINUTES || '90',
    10
);

export function getRestaurantConfig() {
    return {
        openLocal: process.env.RESTAURANT_OPEN_LOCAL || '11:00',
        closeLocal: process.env.RESTAURANT_CLOSE_LOCAL || '22:00',
    };
}

/**
 * Pentru o zi calendaristică YYYY-MM-MM (interpretată în fusul restaurantului),
 * returnează momentele UTC de început ale fiecărui slot liber în grilă.
 */
export function getSlotStartsUtcForDate(dateStr) {
    const [y, mo, d] = dateStr.split('-').map((x) => parseInt(x, 10));
    if (!Number.isFinite(y) || !Number.isFinite(mo) || !Number.isFinite(d)) {
        return [];
    }
    const offsetMin = parseInt(process.env.RESTAURANT_LOCAL_UTC_OFFSET_MINUTES || '180', 10);
    const { openLocal, closeLocal } = getRestaurantConfig();
    const open = parseHm(openLocal);
    const close = parseHm(closeLocal);
    const startMin = open.h * 60 + open.m;
    const endMin = close.h * 60 + close.m;
    const slotMin = SLOT_DURATION_MINUTES;
    const out = [];
    for (let m = startMin; m + slotMin <= endMin; m += slotMin) {
        const hh = Math.floor(m / 60);
        const mm = m % 60;
        const localAsUtc = Date.UTC(y, mo - 1, d, hh, mm, 0);
        const utcMs = localAsUtc - offsetMin * 60 * 1000;
        out.push(new Date(utcMs));
    }
    return out;
}
