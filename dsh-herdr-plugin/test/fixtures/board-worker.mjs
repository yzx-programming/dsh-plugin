import { BoardStore } from '../../lib/board-store.js';
import { BoardService } from '../../lib/board.js';

const [dir, prefix, count] = process.argv.slice(2);
const svc = new BoardService({ store: new BoardStore({ dir }), briefDir: '' });
for (let i = 0; i < Number(count); i++) {
  await svc.addDecision('tm1', { title: `${prefix}-${i}`, conclusion: `c-${i}` }, { actor: { kind: 'member', slot: 'left' } });
}
