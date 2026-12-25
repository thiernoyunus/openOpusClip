/** The server's own message for a failed response (FastAPI `detail`), else `fallback`. */
export async function readErrorMessage(res, fallback) {
    try {
        const { detail } = await res.json();
        if (detail) return typeof detail === 'string' ? detail : JSON.stringify(detail);
    } catch {
        /* not JSON */
    }
    return fallback;
}
