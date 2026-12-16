import { encodeProRes } from './prores.js';

onmessage = ({ data: { id, px, w, h } }) => {
  try {
    const bytes = encodeProRes(px, w, h, true);
    postMessage({ id, bytes, px }, [bytes.buffer, px.buffer]);
  } catch (e) {
    postMessage({ id, error: e.message });
  }
};
