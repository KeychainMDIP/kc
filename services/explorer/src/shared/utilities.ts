import type { CSSProperties } from "react";

export function getTypeStyle(type: string): CSSProperties {
    const base = { fontWeight: "bold" as const };
    switch (type) {
    case "create":
        return { ...base, color: "green" };
    case "update":
        return { ...base, color: "orange" };
    case "delete":
        return { ...base, color: "red" };
    default:
        return base;
    }
}

export function handleCopyDID(did: string, setError: (error: unknown) => void) {
    navigator.clipboard.writeText(did).catch((err) => {
        setError(err);
    });
}

export function parsePositiveInteger(value: string | null, fallback: number): number {
    const parsed = Number.parseInt(value ?? "", 10);

    if (Number.isInteger(parsed) && parsed > 0) {
        return parsed;
    }

    return fallback;
}

export function parseNonNegativeInteger(value: string | null, fallback: number): number {
    const parsed = Number.parseInt(value ?? "", 10);

    if (Number.isInteger(parsed) && parsed >= 0) {
        return parsed;
    }

    return fallback;
}

export function formatTimestamp(value: string): string {
    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
        return value;
    }

    return `${date.toISOString().replace("T", " ").slice(0, 16)}Z`;
}
