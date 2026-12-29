// Run: node src/components/editor/panelFaces.selfcheck.mjs
import assert from 'node:assert/strict';
import { facesForPanels } from './panelFaces.js';

const face = {}, content = { content: true };

// Screenshare: the speaker panel comes second and follows the tracked person.
assert.deepEqual(facesForPanels([content, face], [0], [1, 0]), [0, 0]);
assert.deepEqual(facesForPanels([face, content], [0], [0]), [0, 0]);
// Split fills the second panel, also on a clip that tracked nobody.
assert.deepEqual(facesForPanels([face, face], [0], [1, 0]), [0, 1]);
assert.deepEqual(facesForPanels([face, face], [], [1, 0]), [1, 0]);
// A chosen order survives a trip through one-panel and content layouts.
assert.deepEqual(facesForPanels([face], [1, 0], [0, 1]), [1, 0]);
assert.deepEqual(facesForPanels([face, face, face], [1, 0], [0, 1, 2]), [1, 0, 2]);
// Fewer people than panels, or none: the rest stay unassigned.
assert.deepEqual(facesForPanels([face, face], [0], [0]), [0]);
assert.deepEqual(facesForPanels([content, face], [], []), []);

console.log('panelFaces selfcheck: ok');
