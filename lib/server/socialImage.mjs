import { readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

export async function generateSocialImage() {
  const assets = path.join(process.cwd(), 'public/images');
  const logo = await sharp(await readFile(path.join(assets, 'demeters-logo.svg')))
    .resize({ width: 880 }).png().toBuffer();
  const panel = Buffer.from('<svg width="1200" height="190"><rect width="1200" height="190" fill="#f7f6f2" fill-opacity="0.94"/></svg>');
  return sharp(await readFile(path.join(assets, 'demeters-salon-og.webp')))
    .resize(1200, 630, { fit: 'cover', position: 'centre' })
    .composite([{ input: panel, top: 0, left: 0 }, { input: logo, top: 39, left: 160 }])
    .png().toBuffer();
}
