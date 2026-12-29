/** Save a video to the Downloads folder (fetch to a blob, so it saves instead of navigating). */
export async function saveVideo(url, filename) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('Download failed');
    const blobUrl = window.URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.style.display = 'none';
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    window.URL.revokeObjectURL(blobUrl);
    document.body.removeChild(a);
}
