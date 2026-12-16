'use strict';

/*
 * Zones d'arrosage de l'IrriSense 2.
 * /wr/getMapList renvoie la carte du jardin ; les zones (« regions ») sont soit dans
 * la réponse, soit dans un fichier JSON hébergé par Aiper (S3) dont l'URL est donnée.
 * Logique reprise de ha-aiper-irrisense-2 (Merlz, licence MIT).
 */

const URL_KEYS = ['url', 'mapUrl', 'fileUrl', 'downloadUrl', 'mapFileUrl'];
const REGION_TYPES = { 0: 'area', 1: 'line', 2: 'point' };

function isAllowedUrl(u) {
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && (/\.aiper\.com$/i.test(url.hostname) || /\.amazonaws\.com$/i.test(url.hostname));
  } catch (e) {
    return false;
  }
}

function findMapUrls(obj, out = new Set()) {
  if (Array.isArray(obj)) obj.forEach((v) => findMapUrls(v, out));
  else if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (URL_KEYS.includes(k) && typeof v === 'string' && isAllowedUrl(v)) out.add(v);
      else if (v && typeof v === 'object') findMapUrls(v, out);
    }
  }
  return [...out];
}

function findRegions(obj, out = []) {
  if (Array.isArray(obj)) obj.forEach((v) => findRegions(v, out));
  else if (obj && typeof obj === 'object') {
    if (Array.isArray(obj.regions)) {
      for (const r of obj.regions) {
        if (!r || typeof r !== 'object' || r.id === undefined || r.id === null) continue;
        const type = Number(r.type) || 0;
        out.push({
          id: Number(r.id),
          name: String(r.name || `Zone ${r.id}`),
          type: REGION_TYPES[type] || 'area',
        });
      }
    }
    for (const [k, v] of Object.entries(obj)) if (k !== 'regions' && v && typeof v === 'object') findRegions(v, out);
  }
  return out;
}

function dedupe(list) {
  const seen = new Map();
  for (const z of list) if (!Number.isNaN(z.id) && !seen.has(z.id)) seen.set(z.id, z);
  return [...seen.values()];
}

/** Charge la liste des zones d'un arroseur. */
async function loadZones(client, sn) {
  const data = await client.callData('/wr/getMapList', { sn });
  let zones = findRegions(data);
  if (!zones.length) {
    for (const url of findMapUrls(data)) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
        if (!res.ok) continue;
        zones = zones.concat(findRegions(await res.json()));
      } catch (e) {
        /* carte illisible : on essaie la suivante */
      }
    }
  }
  return dedupe(zones);
}

module.exports = { loadZones, findMapUrls, findRegions, isAllowedUrl };
