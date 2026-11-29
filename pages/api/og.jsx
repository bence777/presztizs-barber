import { secureHandler } from '../../lib/server/security';
/* eslint-disable @next/next/no-img-element -- ImageResponse renders a bitmap, not an HTML page. */
import DemetersLogo from '../../components/DemetersLogo';
import { ImageResponse } from 'next/og';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

// Satori accepts PNG/JPEG; retain the supplied WebP as the source asset.
let salonImage;
function getSalonImage() {
  if (!salonImage) {
    salonImage = readFile(path.join(process.cwd(), 'public/images/demeters-salon-og.webp'))
      .then(bytes => sharp(bytes).resize(520, 630, { fit: 'cover', position: 'centre' }).png().toBuffer())
      .then(bytes => `data:image/png;base64,${bytes.toString('base64')}`)
      .catch(error => { salonImage = null; throw error; });
  }
  return salonImage;
}

async function handler(req, res) {
  res.setHeader('X-Robots-Tag', 'noindex, follow');
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).end();
  const en = req.query.lang === 'en';
  try {
    const photo = await getSalonImage();
    const png = new ImageResponse(<div style={{ width: '100%', height: '100%', background: '#f7f6f2', color: '#20201e', display: 'flex', fontFamily: 'sans-serif' }}>
      <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '52px 48px', width: 680 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <DemetersLogo width={330} height={43} />
          <span style={{ fontSize: 14, letterSpacing: 3, color: '#686861' }}>PROFESSIONAL MEN’S HAIR STUDIO</span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          <div style={{ display: 'flex', flexDirection: 'column', fontSize: 72, fontWeight: 700, lineHeight: 1.04, letterSpacing: -3 }}>
            <span>{en ? 'Great hair.' : 'Jó haj.'}</span>
            <span>{en ? 'Great presence.' : 'Jó megjelenés.'}</span>
          </div>
          <div style={{ display: 'flex', fontSize: 24, lineHeight: 1.4, color: '#60605a', maxWidth: 540 }}>{en ? 'Men’s haircuts and beard grooming in the heart of Debrecen.' : 'Férfi hajvágás és szakállformázás Debrecen szívében.'}</div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid #d8d7d0', paddingTop: 24, fontSize: 18 }}>
          <span>demeters.hu</span>
          <span>{en ? 'Book online →' : 'Foglalj online →'}</span>
        </div>
      </div>
      <img alt="" src={photo} width={520} height={630} style={{ objectFit: 'cover' }} />
    </div>, { width: 1200, height: 630 });
    const body = Buffer.from(await png.arrayBuffer());
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
    return req.method === 'HEAD' ? res.status(200).end() : res.status(200).send(body);
  } catch (error) {
    console.error('[seo/og]', error.code || 'render_failed');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).end();
  }
}

export default secureHandler(handler, { path: '/api/og' });
