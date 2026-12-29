/**
 * Who each panel of a layout follows: people already assigned to the clip keep
 * their order, then the others seen in it (`seenIds`, most visible first).
 * Content panels follow nobody; they repeat the first id because one-panel
 * layouts and other aspect ratios read trackedFaceIds[0].
 */
export function facesForPanels(panels, assignedIds, seenIds) {
    const ids = [...new Set([...assignedIds, ...seenIds])];
    // One panel: keep every id, so going back to a split restores its people.
    if (panels.length === 1) return assignedIds;
    let next = 0;
    return panels.map((p) => (p.content ? ids[0] : ids[next++])).filter((id) => id != null);
}
