/*
 * network.js — minimal HTTPS helpers built on Node's built-in https.
 * =============================================================================
 * No heavy HTTP dependency. Every request is timeout-guarded and follows a
 * bounded number of redirects. Two flavors:
 *   fetchBuffer() — binary (tiles)
 *   fetchJson()   — text -> JSON (elevation, geocoder)
 *
 * We are a polite network citizen: a real User-Agent is always sent.
 * ============================================================================
 */
'use strict';

const https = require('https');
const http = require('http');
const { URL } = require('url');

const DEFAULT_UA = 'ProspectorMap/1.0 (+https://prospectormap.app)';
const MAX_REDIRECTS = 4;

function request(urlStr, { timeout = 15000, headers = {}, redirectsLeft = MAX_REDIRECTS } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch (e) {
      return reject(new Error(`bad url: ${urlStr}`));
    }
    const lib = url.protocol === 'http:' ? http : https;
    const req = lib.get(
      url,
      {
        headers: { 'User-Agent': DEFAULT_UA, ...headers },
      },
      (res) => {
        const status = res.statusCode || 0;

        // follow redirects
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return reject(new Error('too many redirects'));
          const next = new URL(res.headers.location, url).toString();
          return resolve(
            request(next, { timeout, headers, redirectsLeft: redirectsLeft - 1 })
          );
        }

        if (status < 200 || status >= 300) {
          res.resume();
          return reject(new Error(`HTTP ${status} for ${urlStr}`));
        }

        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        );
      }
    );

    req.setTimeout(timeout, () => {
      req.destroy(new Error(`timeout after ${timeout}ms: ${urlStr}`));
    });
    req.on('error', reject);
  });
}

async function fetchBuffer(urlStr, opts = {}) {
  const { body, headers } = await request(urlStr, opts);
  return { buffer: body, contentType: headers['content-type'] || '' };
}

async function fetchJson(urlStr, opts = {}) {
  const { body } = await request(urlStr, { timeout: 12000, ...opts });
  return JSON.parse(body.toString('utf8'));
}

module.exports = { request, fetchBuffer, fetchJson, DEFAULT_UA };
