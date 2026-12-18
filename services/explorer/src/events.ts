const dayMs = 86_400_000;

export function defaultEventDates(now = Date.now()) {
    return {
        dateFrom: new Date(now - dayMs).toISOString().slice(0, 10),
        dateTo: new Date(now).toISOString().slice(0, 10),
    };
}

export function eventTimeBounds(dateFrom: string, dateTo: string) {
    // Search Server compares millisecond timestamps strictly on both sides.
    const nextDay = Date.parse(dateTo) + dayMs;
    return {
        updatedAfter: dateFrom ? new Date(Date.parse(dateFrom) - 1).toISOString() : undefined,
        // Extended ISO years start with '+' and sort before four-digit years in text columns.
        updatedBefore: nextDay < Date.UTC(10_000, 0) ? new Date(nextDay).toISOString() : undefined,
    };
}

export function eventPageCount(total: number, pageSize: number) {
    return Math.max(1, Math.ceil(total / pageSize));
}

export function clampEventPage(page: number, total: number, pageSize: number) {
    return Math.min(page, eventPageCount(total, pageSize) - 1);
}
