import test from 'node:test';
import assert from 'node:assert/strict';
import { generateWAMessageContent } from '@whiskeysockets/baileys';
import sharp from 'sharp';

// Baileys 7.2 treats sharp as optional and silently sends images without a preview when it is
// missing. This project therefore depends on sharp directly.
test('sent images carry a thumbnail and their dimensions', async () => {
  const image = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#336699' } }).png().toBuffer();
  const { imageMessage } = await generateWAMessageContent({ image, mimetype: 'image/png' },
    { upload: async () => ({ mediaUrl: 'https://example.invalid/x', directPath: '/x' }) });
  assert.ok(imageMessage.jpegThumbnail?.length > 100);
  assert.deepEqual([imageMessage.width, imageMessage.height], [64, 48]);
});
