const MAX_MISSES = 40;

/**
 * Check a background task until it is done, and return its final status.
 * A busy computer can miss a check while the work carries on, so only a long
 * run of failed checks, or a 404 (the task no longer exists), counts as lost.
 */
export async function pollTask(url, { intervalMs = 1500, lostMessage, onStatus }) {
    let misses = 0;
    for (;;) {
        await new Promise((r) => setTimeout(r, intervalMs));
        let task = null;
        let gone = false;
        try {
            const res = await fetch(url);
            gone = res.status === 404;
            if (res.ok) task = await res.json();
        } catch { /* counted below */ }
        misses = task ? 0 : misses + 1;
        if (gone || misses >= MAX_MISSES) throw new Error(lostMessage);
        onStatus?.(task);
        if (task?.status === 'done') return task;
        if (task?.status === 'error') throw new Error(task.error || 'The task failed.');
    }
}
