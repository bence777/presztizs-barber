import { secureHandler } from '../../lib/server/security';
import { generateSocialImage } from '../../lib/server/socialImage.mjs';

let image;
function getImage() {
  if (!image) image = generateSocialImage().catch(error => { image = null; throw error; });
  return image;
}

async function handler(req, res) {
  res.setHeader('X-Robots-Tag', 'noindex, follow');
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).end();
  try {
    const body = await getImage();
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
