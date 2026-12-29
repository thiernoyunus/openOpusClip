// JSON values in localStorage. Storage can be missing, full or blocked (private
// windows), so a failed read gives the fallback and a failed write is ignored.

export function readJson(key, fallback) {
    try {
        const raw = localStorage.getItem(key);
        return raw == null ? fallback : JSON.parse(raw);
    } catch {
        return fallback;
    }
}

export function writeJson(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // storage unavailable
    }
}
