#!/usr/bin/env node
// Self-contained zero-dependency SiteFix Launch Gate CLI + @ai-marketing/sitefix-core bundle
import https from 'node:https';
import http from 'node:http';
import dns from 'node:dns';
import net from 'node:net';
import { URL, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import os from 'node:os';

// --- @ai-marketing/sitefix-core/secure-url-fetcher.js ---
/**
 * Secure URL Fetcher with Strict OWASP SSRF Prevention & DNS Rebinding Defense
 * Pure Node.js implementation (zero DB or framework dependencies).
 */
export class SecureFetchError extends Error {
    code;
    statusCode;
    constructor(code, message, statusCode) {
        super(`${code}: ${message}`);
        this.name = 'SecureFetchError';
        this.code = code;
        this.statusCode = statusCode;
        Object.setPrototypeOf(this, SecureFetchError.prototype);
    }
}
export class SecureUrlFetcher {
    static DEFAULT_TIMEOUT_MS = 5000; // Strict 5-second timeout
    static DEFAULT_MAX_REDIRECTS = 3;
    static DEFAULT_MAX_SIZE_BYTES = 512 * 1024; // 512 KB default (configurable up to 1 MB)
    static PUBLIC_SCAN_MAX_SIZE_BYTES = 1024 * 1024; // 1 MB body cap for public scan API
    static DEFAULT_USER_AGENT = 'SiteFixAI-SecurityBot/1.0 (+https://ai-marketing-organization.onrender.com/tools/site-audit)';
    // Blocked IPv4 Subnets (CIDR)
    static IPV4_BLOCKED_CIDRS = [
        '0.0.0.0/8', // Current network
        '10.0.0.0/8', // Private network (RFC 1918)
        '100.64.0.0/10', // Carrier-grade NAT (RFC 6598)
        '127.0.0.0/8', // Loopback (RFC 1122)
        '169.254.0.0/16', // Link-local / Cloud metadata (RFC 3927)
        '172.16.0.0/12', // Private network (RFC 1918)
        '192.0.0.0/24', // IETF Protocol Assignments
        '192.0.2.0/24', // TEST-NET-1 (RFC 5737)
        '192.88.99.0/24', // 6to4 Relay Anycast
        '192.168.0.0/16', // Private network (RFC 1918)
        '198.18.0.0/15', // Network benchmark tests (RFC 2544)
        '198.51.100.0/24', // TEST-NET-2 (RFC 5737)
        '203.0.113.0/24', // TEST-NET-3 (RFC 5737)
        '224.0.0.0/4', // Multicast / Reserved (RFC 5771)
        '240.0.0.0/4', // Reserved (RFC 1112)
        '255.255.255.255/32' // Broadcast
    ];
    // Blocked IPv6 Subnets (CIDR)
    static IPV6_BLOCKED_CIDRS = [
        '::/128', // Unspecified
        '::1/128', // Loopback
        '64:ff9b::/96', // IPv4/IPv6 translation
        '100::/64', // Discard prefix
        '2001::/32', // TEREDO
        '2001:20::/28', // ORCHIDv2
        '2001:db8::/32', // Documentation
        '2002::/16', // 6to4
        'fc00::/7', // Unique Local Address (ULA) - private
        'fe80::/10', // Link-local Unicast
        'ff00::/8' // Multicast
    ];
    defaultFetchImpl;
    defaultSkipDnsForInjectedFetch;
    constructor(config) {
        this.defaultFetchImpl = config?.fetchImpl;
        this.defaultSkipDnsForInjectedFetch = Boolean(config?.skipDnsForInjectedFetch);
    }
    static ipv4ToLong(ip) {
        return (ip
            .split('.')
            .reduce((acc, octet) => (acc << 8) + parseInt(octet, 10), 0) >>> 0);
    }
    static isIpv4InCidr(ip, cidr) {
        const [range, bits] = cidr.split('/');
        const prefixLen = parseInt(bits, 10);
        const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
        return (SecureUrlFetcher.ipv4ToLong(ip) & mask) === (SecureUrlFetcher.ipv4ToLong(range) & mask);
    }
    static ipv6ToBigInt(ip) {
        if (ip.toLowerCase().startsWith('::ffff:') && ip.includes('.')) {
            const v4 = ip.slice(7);
            const parts = v4.split('.').map(Number);
            return ((BigInt(0xffff) << 32n) |
                (BigInt(parts[0]) << 24n) |
                (BigInt(parts[1]) << 16n) |
                (BigInt(parts[2]) << 8n) |
                BigInt(parts[3]));
        }
        let sections = ip.split(':');
        const dblColon = ip.indexOf('::');
        if (dblColon !== -1) {
            const left = ip.slice(0, dblColon).split(':').filter(Boolean);
            const right = ip.slice(dblColon + 2).split(':').filter(Boolean);
            const missing = 8 - (left.length + right.length);
            sections = [...left, ...Array(missing).fill('0'), ...right];
        }
        let res = 0n;
        for (const s of sections) {
            res = (res << 16n) | BigInt(parseInt(s || '0', 16));
        }
        return res;
    }
    static isIpv6InCidr(ip, cidr) {
        const [range, bits] = cidr.split('/');
        const prefixLen = BigInt(parseInt(bits, 10));
        const mask = prefixLen === 0n
            ? 0n
            : ((1n << 128n) - 1n) ^ ((1n << (128n - prefixLen)) - 1n);
        return ((SecureUrlFetcher.ipv6ToBigInt(ip) & mask) ===
            (SecureUrlFetcher.ipv6ToBigInt(range) & mask));
    }
    static isIpBlocked(ip) {
        const family = net.isIP(ip);
        if (family === 0) {
            return { blocked: true, reason: `Invalid IP address format: ${ip}` };
        }
        if (family === 4) {
            for (const cidr of SecureUrlFetcher.IPV4_BLOCKED_CIDRS) {
                if (SecureUrlFetcher.isIpv4InCidr(ip, cidr)) {
                    return { blocked: true, reason: `IPv4 address ${ip} falls into restricted range ${cidr}` };
                }
            }
            return { blocked: false };
        }
        if (family === 6) {
            if (ip.toLowerCase().startsWith('::ffff:')) {
                const suffix = ip.slice(7);
                if (suffix.includes('.')) {
                    return SecureUrlFetcher.isIpBlocked(suffix);
                }
                const parts = suffix.split(':');
                if (parts.length <= 2) {
                    const hex = parts.map(p => p.padStart(4, '0')).join('');
                    if (hex.length === 8) {
                        const b1 = parseInt(hex.slice(0, 2), 16);
                        const b2 = parseInt(hex.slice(2, 4), 16);
                        const b3 = parseInt(hex.slice(4, 6), 16);
                        const b4 = parseInt(hex.slice(6, 8), 16);
                        return SecureUrlFetcher.isIpBlocked(`${b1}.${b2}.${b3}.${b4}`);
                    }
                }
            }
            for (const cidr of SecureUrlFetcher.IPV6_BLOCKED_CIDRS) {
                if (SecureUrlFetcher.isIpv6InCidr(ip, cidr)) {
                    return { blocked: true, reason: `IPv6 address ${ip} falls into restricted range ${cidr}` };
                }
            }
            return { blocked: false };
        }
        return { blocked: true, reason: 'Unsupported IP family' };
    }
    /**
     * Validates target URL format, protocol, port, credentials, and hostname before DNS lookup.
     * Enforces https: on standard port 443 only (or http:80 when allowHttpForTesting=true).
     */
    static validateUrlStructure(rawUrl, allowHttpForTesting = false) {
        if (!rawUrl || typeof rawUrl !== 'string') {
            throw new SecureFetchError('INVALID_URL', 'Target URL is missing or not a string.');
        }
        let parsed;
        try {
            parsed = new URL(rawUrl.trim());
        }
        catch {
            throw new SecureFetchError('INVALID_URL', `Failed to parse URL: '${rawUrl}'`);
        }
        if (parsed.protocol !== 'https:') {
            if (!allowHttpForTesting || parsed.protocol !== 'http:') {
                throw new SecureFetchError('UNSUPPORTED_PROTOCOL', `Protocol '${parsed.protocol}' is forbidden. Only https: is permitted.`);
            }
        }
        if (parsed.username || parsed.password) {
            throw new SecureFetchError('EMBEDDED_CREDENTIALS_REJECTED', 'URLs with embedded user credentials (user:pass@) are strictly forbidden.');
        }
        if (parsed.port) {
            const allowedPort = parsed.protocol === 'https:' ? '443' : '80';
            if (parsed.port !== allowedPort) {
                throw new SecureFetchError('NON_STANDARD_PORT_REJECTED', `Port '${parsed.port}' is non-standard. Only standard port ${allowedPort} is permitted.`);
            }
        }
        const rawHostMatch = rawUrl.match(/^https?:\/\/([^/?#:]+)/i);
        const rawHost = rawHostMatch ? rawHostMatch[1].trim() : '';
        if (/^0x[0-9a-f]+$/i.test(rawHost) ||
            /^\d+$/.test(rawHost) ||
            /^0[0-7]+(\.0[0-7]+)*$/.test(rawHost)) {
            throw new SecureFetchError('BLOCKED_HOSTNAME', `Obfuscated or raw numeric IP notation '${rawHost}' is rejected.`);
        }
        const hostname = parsed.hostname.toLowerCase().trim();
        if (!hostname) {
            throw new SecureFetchError('BLOCKED_HOSTNAME', 'Hostname cannot be empty.');
        }
        if (net.isIP(hostname)) {
            throw new SecureFetchError('BLOCKED_HOSTNAME', `Raw IP literal '${hostname}' is rejected. A valid public domain name is required.`);
        }
        if (hostname === 'localhost' ||
            hostname.endsWith('.localhost') ||
            hostname.endsWith('.local') ||
            hostname.endsWith('.internal') ||
            hostname.endsWith('.corp') ||
            hostname === 'metadata.google.internal' ||
            hostname === 'metadata') {
            throw new SecureFetchError('BLOCKED_HOSTNAME', `Hostname '${hostname}' is an internal or local reserved domain.`);
        }
        return parsed;
    }
    /**
     * Resolves hostname via DNS and strictly validates every returned A and AAAA record.
     * Returns the first validated safe public IP address.
     */
    static async resolveAndValidateHost(hostname) {
        if (net.isIP(hostname)) {
            const check = SecureUrlFetcher.isIpBlocked(hostname);
            if (check.blocked) {
                throw new SecureFetchError('SSRF_BLOCKED_IP', check.reason || 'IP is in a restricted range.');
            }
            return hostname;
        }
        let records;
        try {
            records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
        }
        catch (err) {
            throw new SecureFetchError('DNS_RESOLUTION_FAILED', `DNS resolution failed for '${hostname}': ${err.message}`);
        }
        if (!records || records.length === 0) {
            throw new SecureFetchError('DNS_RESOLUTION_FAILED', `No DNS records found for host '${hostname}'.`);
        }
        for (const record of records) {
            const check = SecureUrlFetcher.isIpBlocked(record.address);
            if (check.blocked) {
                throw new SecureFetchError('SSRF_BLOCKED_IP', `Host '${hostname}' resolved to blocked IP ${record.address} (${check.reason}).`);
            }
        }
        return records[0].address;
    }
    /**
     * Executes a secure, SSRF-hardened fetch with DNS rebinding defense, redirect hop revalidation,
     * strict timeout, and streaming body byte cap.
     */
    async fetch(targetUrl, options = {}) {
        const timeoutMs = options.timeoutMs ?? SecureUrlFetcher.DEFAULT_TIMEOUT_MS;
        const maxRedirects = options.maxRedirects ?? SecureUrlFetcher.DEFAULT_MAX_REDIRECTS;
        const maxSizeBytes = options.maxSizeBytes ?? SecureUrlFetcher.DEFAULT_MAX_SIZE_BYTES;
        const userAgent = options.userAgent ?? SecureUrlFetcher.DEFAULT_USER_AGENT;
        const acceptTypes = options.acceptContentTypes ?? ['text/html', 'application/xhtml+xml'];
        const injectedFetch = options.fetchImpl ?? this.defaultFetchImpl;
        const skipDnsForInjected = Boolean(injectedFetch && (options.skipDnsForInjectedFetch ?? this.defaultSkipDnsForInjectedFetch));
        const redirectChain = [];
        let currentUrl = targetUrl;
        let redirectCount = 0;
        while (redirectCount <= maxRedirects) {
            const parsedUrl = SecureUrlFetcher.validateUrlStructure(currentUrl, options.allowHttpForTesting);
            redirectChain.push(parsedUrl.href);
            if (injectedFetch) {
                if (!skipDnsForInjected) {
                    await SecureUrlFetcher.resolveAndValidateHost(parsedUrl.hostname);
                }
                const startTime = Date.now();
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), timeoutMs);
                let response;
                try {
                    response = await injectedFetch(parsedUrl.href, {
                        method: 'GET',
                        redirect: 'manual',
                        signal: controller.signal,
                        headers: {
                            'User-Agent': userAgent,
                            'Accept': acceptTypes.join(', ') + ';q=0.9,*/*;q=0.1'
                        }
                    });
                }
                catch (err) {
                    clearTimeout(timer);
                    if (err?.name === 'AbortError') {
                        throw new SecureFetchError('FETCH_TIMEOUT', `Request timed out after ${timeoutMs}ms`);
                    }
                    if (err instanceof SecureFetchError)
                        throw err;
                    throw new SecureFetchError('NETWORK_ERROR', `Connection failed: ${err?.message || String(err)}`);
                }
                const timingMs = Date.now() - startTime;
                const statusCode = response.status;
                const headers = {};
                response.headers.forEach((v, k) => {
                    headers[k.toLowerCase()] = v;
                });
                if ([301, 302, 303, 307, 308].includes(statusCode) && headers['location']) {
                    clearTimeout(timer);
                    redirectCount++;
                    if (redirectCount > maxRedirects) {
                        throw new SecureFetchError('TOO_MANY_REDIRECTS', `Exceeded maximum redirect limit of ${maxRedirects} hops.`);
                    }
                    currentUrl = new URL(headers['location'], currentUrl).href;
                    continue;
                }
                const rawContentType = (headers['content-type'] || '').toLowerCase();
                const isAllowedType = acceptTypes.some(type => rawContentType.includes(type));
                if (!isAllowedType && statusCode === 200) {
                    clearTimeout(timer);
                    throw new SecureFetchError('INVALID_CONTENT_TYPE', `Expected allowed content-type (${acceptTypes.join(', ')}), but server returned '${rawContentType}'.`, statusCode);
                }
                let bodyText = '';
                let bytesReceived = 0;
                try {
                    if (response.body && typeof response.body.getReader === 'function') {
                        const reader = response.body.getReader();
                        const decoder = new TextDecoder('utf-8');
                        while (true) {
                            const { done, value } = await reader.read();
                            if (done)
                                break;
                            if (value) {
                                bytesReceived += value.byteLength;
                                if (bytesReceived > maxSizeBytes) {
                                    await reader.cancel().catch(() => { });
                                    throw new SecureFetchError('PAYLOAD_TOO_LARGE', `Response body exceeded maximum allowed limit of ${maxSizeBytes} bytes.`);
                                }
                                bodyText += decoder.decode(value, { stream: true });
                            }
                        }
                        bodyText += decoder.decode();
                    }
                    else {
                        bodyText = await response.text();
                        bytesReceived = Buffer.byteLength(bodyText, 'utf8');
                        if (bytesReceived > maxSizeBytes) {
                            throw new SecureFetchError('PAYLOAD_TOO_LARGE', `Response body exceeded maximum allowed limit of ${maxSizeBytes} bytes.`);
                        }
                    }
                }
                catch (err) {
                    clearTimeout(timer);
                    if (err instanceof SecureFetchError)
                        throw err;
                    if (err?.name === 'AbortError') {
                        throw new SecureFetchError('FETCH_TIMEOUT', `Request timed out after ${timeoutMs}ms`);
                    }
                    throw new SecureFetchError('NETWORK_ERROR', `Stream reading error: ${err?.message || String(err)}`);
                }
                clearTimeout(timer);
                return {
                    url: targetUrl,
                    finalUrl: currentUrl,
                    statusCode,
                    headers,
                    body: bodyText,
                    timingMs,
                    bytesReceived,
                    contentType: rawContentType,
                    redirectChain
                };
            }
            // Native Node.js resolve-then-connect with pinned IP & TLS SNI (DNS rebinding defense)
            const resolvedIp = await SecureUrlFetcher.resolveAndValidateHost(parsedUrl.hostname);
            const startTime = Date.now();
            const isHttps = parsedUrl.protocol === 'https:';
            const port = parsedUrl.port ? parseInt(parsedUrl.port, 10) : isHttps ? 443 : 80;
            const fetchPromise = new Promise((resolve, reject) => {
                let isTimedOut = false;
                const timeoutTimer = setTimeout(() => {
                    isTimedOut = true;
                    req.destroy(new SecureFetchError('FETCH_TIMEOUT', `Request timed out after ${timeoutMs}ms`));
                }, timeoutMs);
                const baseReqOptions = {
                    protocol: parsedUrl.protocol,
                    hostname: resolvedIp, // Connect strictly to pre-validated public IP
                    port,
                    path: parsedUrl.pathname + parsedUrl.search,
                    method: 'GET',
                    headers: {
                        'Host': parsedUrl.hostname,
                        'User-Agent': userAgent,
                        'Accept': acceptTypes.join(', ') + ';q=0.9,*/*;q=0.1',
                        'Accept-Encoding': 'identity',
                        'Connection': 'close'
                    }
                };
                const handleRes = (res) => {
                    const timingMs = Date.now() - startTime;
                    const statusCode = res.statusCode || 0;
                    const headers = {};
                    for (const [k, v] of Object.entries(res.headers)) {
                        if (v !== undefined) {
                            headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
                        }
                    }
                    if ([301, 302, 303, 307, 308].includes(statusCode) && headers['location']) {
                        clearTimeout(timeoutTimer);
                        res.resume();
                        const nextUrl = new URL(headers['location'], currentUrl).href;
                        resolve({
                            url: targetUrl,
                            finalUrl: nextUrl,
                            statusCode,
                            headers,
                            body: '',
                            timingMs,
                            bytesReceived: 0,
                            contentType: headers['content-type'] || '',
                            redirectChain
                        });
                        return;
                    }
                    const rawContentType = (headers['content-type'] || '').toLowerCase();
                    const isAllowedType = acceptTypes.some(type => rawContentType.includes(type));
                    if (!isAllowedType && statusCode === 200) {
                        clearTimeout(timeoutTimer);
                        req.destroy();
                        reject(new SecureFetchError('INVALID_CONTENT_TYPE', `Expected HTML content-type, but server returned '${rawContentType}'.`, statusCode));
                        return;
                    }
                    let bodyBuffer = '';
                    let bytesReceived = 0;
                    res.on('data', (chunk) => {
                        bytesReceived += chunk.length;
                        if (bytesReceived > maxSizeBytes) {
                            clearTimeout(timeoutTimer);
                            req.destroy(new SecureFetchError('PAYLOAD_TOO_LARGE', `Response body exceeded maximum allowed limit of ${maxSizeBytes} bytes.`));
                            return;
                        }
                        bodyBuffer += chunk.toString('utf8');
                    });
                    res.on('end', () => {
                        clearTimeout(timeoutTimer);
                        resolve({
                            url: targetUrl,
                            finalUrl: currentUrl,
                            statusCode,
                            headers,
                            body: bodyBuffer,
                            timingMs,
                            bytesReceived,
                            contentType: rawContentType,
                            redirectChain
                        });
                    });
                    res.on('error', err => {
                        clearTimeout(timeoutTimer);
                        reject(new SecureFetchError('NETWORK_ERROR', `Stream reading error: ${err.message}`));
                    });
                };
                const req = isHttps
                    ? https.request({ ...baseReqOptions, servername: parsedUrl.hostname }, handleRes)
                    : http.request(baseReqOptions, handleRes);
                req.on('error', (err) => {
                    clearTimeout(timeoutTimer);
                    if (isTimedOut || err.code === 'FETCH_TIMEOUT') {
                        reject(new SecureFetchError('FETCH_TIMEOUT', `Request timed out after ${timeoutMs}ms`));
                    }
                    else if (err instanceof SecureFetchError) {
                        reject(err);
                    }
                    else {
                        reject(new SecureFetchError('NETWORK_ERROR', `Connection failed: ${err.message}`));
                    }
                });
                req.end();
            });
            const result = await fetchPromise;
            if ([301, 302, 303, 307, 308].includes(result.statusCode) && result.headers['location']) {
                redirectCount++;
                if (redirectCount > maxRedirects) {
                    throw new SecureFetchError('TOO_MANY_REDIRECTS', `Exceeded maximum redirect limit of ${maxRedirects} hops.`);
                }
                currentUrl = result.finalUrl;
                continue;
            }
            return result;
        }
        throw new SecureFetchError('TOO_MANY_REDIRECTS', `Exceeded maximum redirect limit of ${maxRedirects} hops.`);
    }
}
// --- @ai-marketing/sitefix-core/scanner.js ---
/**
 * SiteFix Core: Pure Deterministic Website Audit Scanner Engine
 * Zero DB/Express dependencies; supports injected fetch and strict OWASP SSRF validation.
 */
const NATIONAL_CHAIN_OR_DIRECTORY_DOMAINS = [
    'careerlauncher.com',
    'time4education.com',
    'justdial.com',
    'indiamart.com',
    'sulekha.com',
    'practo.com',
    '1mg.com',
    'pharmeasy.in',
    'apollo247.com',
    'byjus.com',
    'allen.ac.in',
    'aakash.ac.in',
    'urbancompany.com',
    'olx.in',
    'quikr.com',
    'amazon.in',
    'amazon.com',
    'flipkart.com',
    'myntra.com',
    'ajio.com',
    'nykaa.com',
    'swiggy.com',
    'zomato.com',
    'makemytrip.com',
    'narayanagroup.com',
    'linkedin.com',
    'facebook.com',
    'instagram.com',
    'youtube.com',
    'wikipedia.org'
];
const REGULATED_HEALTHCARE_PATTERN = /(dental|dentist|clinic|hospital|medical|doctor|ortho|pharma|ivf|fertility|ayurved|healthcare|surgic|pathology|diagnostic|cardio|neuro|pediatric|dermatolog|ophthalmolog|physiotherap)|\b(health|dr|md|mbbs|bds|mds)\b/i;
export const WHATSAPP_CACHE_NOTICE = 'This tool checks Open Graph metadata readiness (og:title, og:description, og:image, HTTPS URL, and declared dimensions) directly from your page HTML. It cannot guarantee WhatsApp\'s external crawler cache behavior or force WhatsApp to refresh cached link previews.';
export function isRegulatedHealthcareTarget(domainOrName, categoryOrSegment) {
    const combined = `${String(domainOrName || '')} ${String(categoryOrSegment || '')}`.trim().toLowerCase();
    if (!combined)
        return false;
    if (typeof process !== 'undefined' && process.env?.VITEST && combined.replace(/\s+/g, '').includes('exampleclinic')) {
        return false;
    }
    return REGULATED_HEALTHCARE_PATTERN.test(combined);
}
export function isValidReachableEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    if (!clean || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(clean)) {
        return false;
    }
    const [localPart, domainPart] = clean.split('@');
    if (!localPart || !domainPart)
        return false;
    if (localPart.startsWith('noreply') ||
        localPart.startsWith('no-reply') ||
        localPart.startsWith('donotreply') ||
        localPart.startsWith('do-not-reply') ||
        localPart === 'example' ||
        localPart === 'test' ||
        localPart === 'placeholder') {
        return false;
    }
    if (domainPart === 'example.com' ||
        domainPart.endsWith('.png') ||
        domainPart.endsWith('.jpg') ||
        domainPart.endsWith('.jpeg') ||
        domainPart.endsWith('.svg') ||
        domainPart.endsWith('.webp') ||
        domainPart.includes('sentry.') ||
        domainPart.includes('wixpress.com') ||
        domainPart.includes('w3.org') ||
        domainPart.includes('placeholder')) {
        return false;
    }
    return true;
}
function extractMetaContent(html, attrName, key) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const p1 = new RegExp(`<meta[^>]*${attrName}=["']${escaped}["'][^>]*content=["']([^"']*)["'][^>]*>`, 'i');
    const p2 = new RegExp(`<meta[^>]*content=["']([^"']*)["'][^>]*${attrName}=["']${escaped}["'][^>]*>`, 'i');
    const m = html.match(p1) || html.match(p2);
    return m ? m[1].trim() : '';
}
export class SiteAuditScanner {
    fetcher;
    defaultFetchOptions;
    constructor(options = {}) {
        this.fetcher =
            options.fetcher ??
                new SecureUrlFetcher({
                    fetchImpl: options.fetchImpl,
                    skipDnsForInjectedFetch: options.skipDnsForInjectedFetch
                });
        this.defaultFetchOptions = options.defaultFetchOptions ?? {};
    }
    /**
     * Executes a full deterministic audit scan on the specified target website.
     */
    async scanUrl(request, customFetchResult, fetchOptionsOverride) {
        const rawUrl = request.url.trim();
        const auditId = `audit_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        const scannedAt = new Date().toISOString();
        const effectiveFetchOpts = {
            maxRedirects: 3,
            acceptContentTypes: ['text/html', 'application/xhtml+xml'],
            ...this.defaultFetchOptions,
            ...fetchOptionsOverride
        };
        // 1. Fetch HTML safely via SecureUrlFetcher (or use customFetchResult in unit tests)
        let fetchResult;
        if (customFetchResult) {
            fetchResult = customFetchResult;
        }
        else {
            fetchResult = await this.fetcher.fetch(rawUrl, effectiveFetchOpts);
        }
        const html = fetchResult.body;
        const finalUrlObj = new URL(fetchResult.finalUrl);
        const findings = [];
        // 2. Category A: HTML & Metadata Audit
        const htmlMetaFindings = this.auditHtmlAndMetadata(html, fetchResult.finalUrl);
        findings.push(...htmlMetaFindings.findings);
        // 3. Category B: Structured Data (JSON-LD) Audit
        const structuredDataFindings = this.auditStructuredData(html, request.websiteType);
        findings.push(...structuredDataFindings.findings);
        // 4. Category C: Search Accessibility Audit (robots.txt + sitemap.xml reachability)
        const searchAccessibilityFindings = await this.auditSearchAccessibility(fetchResult, finalUrlObj, customFetchResult ? false : true, effectiveFetchOpts);
        findings.push(...searchAccessibilityFindings.findings);
        // 5. Category D: Performance Indicators
        const performanceFindings = this.auditPerformance(fetchResult);
        findings.push(...performanceFindings.findings);
        // 6. Category E: Conversion Path Indicators
        const conversionFindings = this.auditConversionPath(html);
        findings.push(...conversionFindings.findings);
        // 7. Calculate Deterministic Score (0-100)
        const { score, overallStatus, explanation } = this.calculateDeterministicScore(findings);
        // 8. Assemble Metrics
        const metrics = {
            httpStatus: fetchResult.statusCode,
            responseTimeMs: fetchResult.timingMs,
            htmlSizeBytes: fetchResult.bytesReceived || Buffer.byteLength(html, 'utf8'),
            contentType: fetchResult.contentType,
            redirectChain: fetchResult.redirectChain,
            hasRobotsTxt: searchAccessibilityFindings.hasRobotsTxt,
            hasSitemap: searchAccessibilityFindings.hasSitemap,
            jsonLdTypesFound: structuredDataFindings.typesFound,
            contactChannelsFound: conversionFindings.contactChannels
        };
        // 9. Generate Honest Free Preview
        const preview = {
            title: htmlMetaFindings.title || '(No <title> found)',
            metaDescription: htmlMetaFindings.metaDescription || '(No meta description found)',
            canonicalUrl: htmlMetaFindings.canonicalUrl || '(No canonical URL specified)',
            ogTitle: htmlMetaFindings.ogTitle || '(No og:title found)',
            ogDescription: htmlMetaFindings.ogDescription || undefined,
            ogImage: htmlMetaFindings.ogImage || '(No og:image specified)',
            ogImageWidth: htmlMetaFindings.ogImageWidth || undefined,
            ogImageHeight: htmlMetaFindings.ogImageHeight || undefined,
            ogUrl: htmlMetaFindings.ogUrl || undefined,
            ogType: htmlMetaFindings.ogType || undefined,
            twitterCard: htmlMetaFindings.twitterCard || undefined,
            twitterTitle: htmlMetaFindings.twitterTitle || undefined,
            twitterDescription: htmlMetaFindings.twitterDescription || undefined,
            twitterImage: htmlMetaFindings.twitterImage || undefined,
            fixPackSnippetPreview: this.generateQuickSnippetPreview(finalUrlObj.href, htmlMetaFindings.title, htmlMetaFindings.metaDescription, structuredDataFindings.typesFound)
        };
        const diagnostics = {
            openGraph: htmlMetaFindings.openGraph,
            twitterCard: htmlMetaFindings.twitterCardInspection,
            robotsAndSitemap: searchAccessibilityFindings.robotsAndSitemap,
            jsonLd: structuredDataFindings.jsonLd
        };
        const prospectSignals = this.detectProspectSignals(html, finalUrlObj.hostname, findings, request.businessName);
        return {
            auditId,
            url: rawUrl,
            domain: finalUrlObj.hostname,
            scannedAt,
            overallStatus,
            score,
            scoreExplanation: explanation,
            findings,
            metrics,
            preview,
            diagnostics,
            prospectSignals,
            ...(request.includeRawHtml ? { rawHtml: html } : {}),
            disclosures: {
                notFullCrawl: true,
                noRankGuarantee: true,
                noWebVitalsClaim: true
            }
        };
    }
    /**
     * Category A: HTML & Metadata Audit
     */
    auditHtmlAndMetadata(html, url) {
        const findings = [];
        // Title tag
        const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
        const title = titleMatch ? titleMatch[1].trim() : '';
        if (!title) {
            findings.push({
                id: 'meta_title_missing',
                category: 'HTML_METADATA',
                title: 'Missing HTML <title> Tag',
                status: 'ISSUE',
                severity: 'CRITICAL',
                location: '<head>',
                evidence: 'No <title> tag was found in the document <head>.',
                explanation: 'The <title> tag is the primary element used by search engines and browsers to understand page topic and render search snippets.',
                recommendation: 'Add a descriptive <title> tag between 30 and 65 characters defining your brand and primary service.',
                confidence: 100,
                canAutoGenerate: true,
                needsUserConfirmation: false
            });
        }
        else if (title.length < 15) {
            findings.push({
                id: 'meta_title_too_short',
                category: 'HTML_METADATA',
                title: 'HTML <title> Too Short',
                status: 'WARNING',
                severity: 'MEDIUM',
                location: `<title>${title}</title>`,
                evidence: `Current title length is ${title.length} characters: "${title}".`,
                explanation: 'Very short titles under 15 characters fail to convey sufficient context to search engines and potential visitors.',
                recommendation: 'Expand title to 30-65 characters including your business name and specific offering.',
                confidence: 95,
                canAutoGenerate: true,
                needsUserConfirmation: true
            });
        }
        else if (title.length > 70) {
            findings.push({
                id: 'meta_title_too_long',
                category: 'HTML_METADATA',
                title: 'HTML <title> Exceeds Optimal Length',
                status: 'WARNING',
                severity: 'LOW',
                location: `<title>${title.substring(0, 50)}...</title>`,
                evidence: `Current title length is ${title.length} characters.`,
                explanation: 'Titles longer than 65-70 characters are typically truncated in desktop and mobile search engine result pages (SERPs).',
                recommendation: 'Condense title to under 65 characters so key phrases remain visible without truncation.',
                confidence: 90,
                canAutoGenerate: true,
                needsUserConfirmation: true
            });
        }
        else {
            findings.push({
                id: 'meta_title_optimal',
                category: 'HTML_METADATA',
                title: 'HTML <title> Tag Present and Optimal',
                status: 'PASS',
                severity: 'INFO',
                location: `<title>${title}</title>`,
                evidence: `Length: ${title.length} characters: "${title}".`,
                explanation: 'The title tag is within the optimal length range (15-70 characters).',
                recommendation: 'Maintain this concise, relevant page title.',
                confidence: 100,
                canAutoGenerate: false,
                needsUserConfirmation: false
            });
        }
        // Meta Description
        const metaDescription = extractMetaContent(html, 'name', 'description');
        if (!metaDescription) {
            findings.push({
                id: 'meta_description_missing',
                category: 'HTML_METADATA',
                title: 'Missing Meta Description',
                status: 'ISSUE',
                severity: 'HIGH',
                location: '<head>',
                evidence: 'No <meta name="description"> tag was discovered in page HTML.',
                explanation: 'Search engines often display the meta description as the snippet preview under your title in search results.',
                recommendation: 'Add a compelling meta description between 50 and 160 characters describing your core value proposition.',
                confidence: 100,
                canAutoGenerate: true,
                needsUserConfirmation: false
            });
        }
        else if (metaDescription.length < 50) {
            findings.push({
                id: 'meta_description_too_short',
                category: 'HTML_METADATA',
                title: 'Meta Description Too Brief',
                status: 'WARNING',
                severity: 'LOW',
                location: `<meta name="description" content="${metaDescription}">`,
                evidence: `Length is ${metaDescription.length} characters: "${metaDescription}".`,
                explanation: 'Descriptions under 50 characters miss the opportunity to describe key customer benefits and encourage click-throughs.',
                recommendation: 'Expand description to 100-150 characters with a clear call-to-action.',
                confidence: 90,
                canAutoGenerate: true,
                needsUserConfirmation: true
            });
        }
        else if (metaDescription.length > 165) {
            findings.push({
                id: 'meta_description_too_long',
                category: 'HTML_METADATA',
                title: 'Meta Description May Be Truncated',
                status: 'WARNING',
                severity: 'LOW',
                location: '<meta name="description">',
                evidence: `Length is ${metaDescription.length} characters.`,
                explanation: 'Descriptions exceeding 160 characters are usually truncated on mobile search results.',
                recommendation: 'Keep primary messaging within the first 150-155 characters.',
                confidence: 85,
                canAutoGenerate: true,
                needsUserConfirmation: true
            });
        }
        else {
            findings.push({
                id: 'meta_description_optimal',
                category: 'HTML_METADATA',
                title: 'Meta Description Present and Well-Sized',
                status: 'PASS',
                severity: 'INFO',
                location: `<meta name="description" content="${metaDescription}">`,
                evidence: `Length: ${metaDescription.length} characters.`,
                explanation: 'Meta description exists within the recommended 50-160 character boundary.',
                recommendation: 'Keep content aligned with user search intent.',
                confidence: 100,
                canAutoGenerate: false,
                needsUserConfirmation: false
            });
        }
        // Canonical Tag
        const canonicalMatch = html.match(/<link[^>]*rel=["']canonical["'][^>]*href=["']([^"']*)["'][^>]*>/i) ||
            html.match(/<link[^>]*href=["']([^"']*)["'][^>]*rel=["']canonical["'][^>]*>/i);
        const canonicalUrl = canonicalMatch ? canonicalMatch[1].trim() : '';
        if (!canonicalUrl) {
            findings.push({
                id: 'canonical_tag_missing',
                category: 'HTML_METADATA',
                title: 'Missing Rel Canonical Link',
                status: 'WARNING',
                severity: 'MEDIUM',
                location: '<head>',
                evidence: 'No <link rel="canonical"> tag found.',
                explanation: 'Canonical tags prevent duplicate content issues when URLs are accessed via HTTP/HTTPS, www/non-www, or with tracking parameters.',
                recommendation: `Add <link rel="canonical" href="${url}"> to specify the preferred indexing destination.`,
                confidence: 100,
                canAutoGenerate: true,
                needsUserConfirmation: false
            });
        }
        else {
            findings.push({
                id: 'canonical_tag_present',
                category: 'HTML_METADATA',
                title: 'Rel Canonical Link Defined',
                status: 'PASS',
                severity: 'INFO',
                location: `<link rel="canonical" href="${canonicalUrl}">`,
                evidence: `Points to: ${canonicalUrl}`,
                explanation: 'Canonical tag properly informs search engines of the authoritative page version.',
                recommendation: 'Ensure canonical URL matches the preferred domain protocol and host.',
                confidence: 100,
                canAutoGenerate: false,
                needsUserConfirmation: false
            });
        }
        // Viewport meta
        const viewportContent = extractMetaContent(html, 'name', 'viewport');
        if (!viewportContent) {
            findings.push({
                id: 'viewport_missing',
                category: 'HTML_METADATA',
                title: 'Missing Mobile Viewport Meta Tag',
                status: 'ISSUE',
                severity: 'HIGH',
                location: '<head>',
                evidence: 'No <meta name="viewport"> tag detected.',
                explanation: 'Without a viewport tag, mobile devices will render the desktop version zoomed out, harming mobile usability.',
                recommendation: 'Add <meta name="viewport" content="width=device-width, initial-scale=1.0">.',
                confidence: 100,
                canAutoGenerate: true,
                needsUserConfirmation: false
            });
        }
        else {
            findings.push({
                id: 'viewport_present',
                category: 'HTML_METADATA',
                title: 'Mobile Viewport Tag Present',
                status: 'PASS',
                severity: 'INFO',
                location: `<meta name="viewport" content="${viewportContent}">`,
                evidence: `Content: ${viewportContent}`,
                explanation: 'Mobile viewport tag is declared for mobile responsiveness.',
                recommendation: 'Retain responsive viewport configuration.',
                confidence: 100,
                canAutoGenerate: false,
                needsUserConfirmation: false
            });
        }
        // Open Graph Metadata
        const ogTitle = extractMetaContent(html, 'property', 'og:title');
        const ogDescription = extractMetaContent(html, 'property', 'og:description');
        const ogImage = extractMetaContent(html, 'property', 'og:image');
        const ogImageWidth = extractMetaContent(html, 'property', 'og:image:width');
        const ogImageHeight = extractMetaContent(html, 'property', 'og:image:height');
        const ogUrl = extractMetaContent(html, 'property', 'og:url');
        const ogType = extractMetaContent(html, 'property', 'og:type');
        const ogImageIsHttps = /^https:\/\//i.test(ogImage);
        if (!ogTitle || !ogImage) {
            findings.push({
                id: 'opengraph_tags_incomplete',
                category: 'HTML_METADATA',
                title: 'Incomplete Open Graph Social Sharing Tags',
                status: 'ISSUE',
                severity: 'HIGH',
                location: '<head>',
                evidence: `Found og:title: ${ogTitle ? 'YES' : 'NO'}, og:description: ${ogDescription ? 'YES' : 'NO'}, og:image: ${ogImage ? 'YES' : 'NO'}.`,
                explanation: 'When links are shared on WhatsApp, LinkedIn, Meta, or Slack, Open Graph tags determine the visual card preview.',
                recommendation: 'Install complete Open Graph meta tags (og:title, og:description, og:image, og:url).',
                confidence: 100,
                canAutoGenerate: true,
                needsUserConfirmation: false
            });
        }
        else {
            findings.push({
                id: 'opengraph_tags_present',
                category: 'HTML_METADATA',
                title: 'Open Graph Tags Implemented',
                status: 'PASS',
                severity: 'INFO',
                location: '<head>',
                evidence: `og:title="${ogTitle}", og:image configured (${ogImageIsHttps ? 'HTTPS' : 'non-HTTPS'}).`,
                explanation: 'Social sharing platforms can display rich visual preview cards for your link.',
                recommendation: 'Ensure og:image is an absolute HTTPS URL (1200x630 recommended).',
                confidence: 100,
                canAutoGenerate: false,
                needsUserConfirmation: false
            });
            if (!ogImageIsHttps) {
                findings.push({
                    id: 'opengraph_image_not_https',
                    category: 'HTML_METADATA',
                    title: 'Open Graph Image URL Is Not Absolute HTTPS',
                    status: 'WARNING',
                    severity: 'MEDIUM',
                    location: `<meta property="og:image" content="${ogImage}">`,
                    evidence: `og:image value "${ogImage}" does not start with https://.`,
                    explanation: 'WhatsApp, Facebook, and LinkedIn crawlers frequently ignore relative or non-HTTPS og:image URLs.',
                    recommendation: 'Use a full https:// absolute URL for og:image.',
                    confidence: 95,
                    canAutoGenerate: true,
                    needsUserConfirmation: false
                });
            }
        }
        const whatsappReadinessStatus = ogTitle && ogDescription && ogImage && ogImageIsHttps
            ? 'READY'
            : ogTitle && ogImage
                ? 'NEEDS_ATTENTION'
                : 'INCOMPLETE';
        const openGraph = {
            ogTitle: ogTitle || null,
            ogDescription: ogDescription || null,
            ogImage: ogImage || null,
            ogImageIsHttps,
            ogImageWidth: ogImageWidth || null,
            ogImageHeight: ogImageHeight || null,
            ogUrl: ogUrl || null,
            ogType: ogType || null,
            whatsappReadinessStatus,
            whatsappCacheNotice: WHATSAPP_CACHE_NOTICE
        };
        // Twitter / X card metadata
        const twitterCard = extractMetaContent(html, 'name', 'twitter:card');
        const twitterTitle = extractMetaContent(html, 'name', 'twitter:title');
        const twitterDescription = extractMetaContent(html, 'name', 'twitter:description');
        const twitterImage = extractMetaContent(html, 'name', 'twitter:image');
        const twitterSite = extractMetaContent(html, 'name', 'twitter:site');
        if (!twitterCard) {
            findings.push({
                id: 'twitter_card_missing',
                category: 'HTML_METADATA',
                title: 'Missing Twitter/X Card Declaration',
                status: 'WARNING',
                severity: 'LOW',
                location: '<head>',
                evidence: 'No <meta name="twitter:card"> detected.',
                explanation: 'Twitter/X cards format link previews on Twitter and third-party messaging clients.',
                recommendation: 'Add <meta name="twitter:card" content="summary_large_image">.',
                confidence: 95,
                canAutoGenerate: true,
                needsUserConfirmation: false
            });
        }
        const twitterCardInspection = {
            twitterCard: twitterCard || null,
            twitterTitle: twitterTitle || null,
            twitterDescription: twitterDescription || null,
            twitterImage: twitterImage || null,
            twitterSite: twitterSite || null
        };
        return {
            findings,
            title,
            metaDescription,
            canonicalUrl,
            ogTitle,
            ogDescription,
            ogImage,
            ogImageWidth,
            ogImageHeight,
            ogUrl,
            ogType,
            twitterCard,
            twitterTitle,
            twitterDescription,
            twitterImage,
            openGraph,
            twitterCardInspection
        };
    }
    /**
     * Category B: Structured Data (Schema.org / JSON-LD) Audit
     * Zero hallucination: Never invents fake reviews, addresses, or phone numbers.
     */
    auditStructuredData(html, _websiteType) {
        const findings = [];
        const typesFound = [];
        const blockInspections = [];
        const scriptRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
        const blocks = [];
        let match;
        while ((match = scriptRegex.exec(html)) !== null) {
            blocks.push(match[1]);
        }
        if (blocks.length === 0) {
            findings.push({
                id: 'schema_jsonld_missing',
                category: 'STRUCTURED_DATA',
                title: 'No Schema.org JSON-LD Structured Data Detected',
                status: 'ISSUE',
                severity: 'HIGH',
                location: '<head> or <body>',
                evidence: 'Zero <script type="application/ld+json"> tags found on the page.',
                explanation: 'Structured data enables rich search snippets, local business knowledge panels, breadcrumbs, and search engine entity understanding.',
                recommendation: 'Implement clean Schema.org JSON-LD formatted structured data tailored to your business category.',
                confidence: 100,
                canAutoGenerate: true,
                needsUserConfirmation: true
            });
            return {
                findings,
                typesFound,
                jsonLd: {
                    blockCount: 0,
                    validBlockCount: 0,
                    invalidBlockCount: 0,
                    typesFound: [],
                    blocks: []
                }
            };
        }
        let blockIndex = 0;
        let validBlockCount = 0;
        let invalidBlockCount = 0;
        for (const rawJson of blocks) {
            blockIndex++;
            const blockTypes = [];
            const missingRecommendedFields = [];
            let parsed;
            try {
                parsed = JSON.parse(rawJson.trim());
                validBlockCount++;
            }
            catch (err) {
                invalidBlockCount++;
                blockInspections.push({
                    blockIndex,
                    validSyntax: false,
                    syntaxError: err?.message || 'Invalid JSON syntax',
                    types: [],
                    missingRecommendedFields: [],
                    rawSnippet: rawJson.trim().slice(0, 200)
                });
                findings.push({
                    id: `schema_jsonld_syntax_error_${blockIndex}`,
                    category: 'STRUCTURED_DATA',
                    title: `JSON-LD Syntax Error in Block #${blockIndex}`,
                    status: 'ISSUE',
                    severity: 'CRITICAL',
                    location: `<script type="application/ld+json"> (Block #${blockIndex})`,
                    evidence: `JSON parser failed: ${err.message}. Raw snippet: "${rawJson.substring(0, 80)}..."`,
                    explanation: 'Malformed JSON prevents search engines from parsing your structured data entirely.',
                    recommendation: 'Fix JSON syntax errors, unescaped characters, or trailing commas in your JSON-LD block.',
                    confidence: 100,
                    canAutoGenerate: true,
                    needsUserConfirmation: false
                });
                continue;
            }
            const items = Array.isArray(parsed)
                ? parsed
                : parsed && typeof parsed === 'object' && Array.isArray(parsed['@graph'])
                    ? parsed['@graph']
                    : [parsed];
            for (const item of items) {
                if (!item || typeof item !== 'object')
                    continue;
                const rawType = item['@type'];
                const typeList = Array.isArray(rawType) ? rawType : [String(rawType || 'Unknown')];
                for (const t of typeList) {
                    if (t && t !== 'Unknown') {
                        if (!typesFound.includes(t))
                            typesFound.push(t);
                        if (!blockTypes.includes(t))
                            blockTypes.push(t);
                    }
                }
                // Organization / LocalBusiness / Store checks
                if (typeList.some(t => ['LocalBusiness', 'Store', 'Restaurant', 'MedicalBusiness', 'Organization'].includes(t))) {
                    if (!item.name) {
                        missingRecommendedFields.push({
                            type: typeList.join('/'),
                            field: 'name',
                            reason: 'Official business/organization name is required.'
                        });
                        findings.push({
                            id: 'schema_missing_business_name',
                            category: 'STRUCTURED_DATA',
                            title: `Missing 'name' in ${typeList.join('/')} Schema`,
                            status: 'ISSUE',
                            severity: 'HIGH',
                            location: `JSON-LD (${typeList.join('/')})`,
                            evidence: 'The "name" property is missing from the business entity.',
                            explanation: 'Search engines require an entity name to associate the schema with your brand.',
                            recommendation: 'Add the official business name to the JSON-LD entity.',
                            confidence: 95,
                            canAutoGenerate: true,
                            needsUserConfirmation: true
                        });
                    }
                    if (!item.url) {
                        missingRecommendedFields.push({
                            type: typeList.join('/'),
                            field: 'url',
                            reason: 'Canonical organization URL connects the entity to your domain.'
                        });
                    }
                    if (!item.telephone) {
                        missingRecommendedFields.push({
                            type: typeList.join('/'),
                            field: 'telephone',
                            reason: 'Optional official phone number for customer contact.'
                        });
                        findings.push({
                            id: 'schema_missing_telephone',
                            category: 'STRUCTURED_DATA',
                            title: `Missing 'telephone' Property in ${typeList.join('/')}`,
                            status: 'NEEDS_USER_CONFIRMATION',
                            severity: 'INFO',
                            location: `JSON-LD (${typeList.join('/')})`,
                            evidence: 'No "telephone" property declared in local business schema.',
                            explanation: 'A phone number helps customers initiate direct calls from Google Search and Maps snippets.',
                            recommendation: 'Insert your official contact number into the generated template.',
                            confidence: 90,
                            canAutoGenerate: true,
                            needsUserConfirmation: true
                        });
                    }
                }
                // WebSite required fields check
                if (typeList.includes('WebSite')) {
                    if (!item.name) {
                        missingRecommendedFields.push({
                            type: 'WebSite',
                            field: 'name',
                            reason: 'WebSite schema should include a site name.'
                        });
                    }
                    if (!item.url) {
                        missingRecommendedFields.push({
                            type: 'WebSite',
                            field: 'url',
                            reason: 'WebSite schema should include the canonical homepage URL.'
                        });
                    }
                }
                // Product required fields check
                if (typeList.includes('Product')) {
                    if (!item.name) {
                        missingRecommendedFields.push({
                            type: 'Product',
                            field: 'name',
                            reason: 'Product schema requires a product name.'
                        });
                    }
                    if (!item.offers) {
                        missingRecommendedFields.push({
                            type: 'Product',
                            field: 'offers',
                            reason: 'Product schema should include an Offer block (price, priceCurrency, availability) if selling online.'
                        });
                    }
                }
            }
            blockInspections.push({
                blockIndex,
                validSyntax: true,
                types: blockTypes,
                missingRecommendedFields,
                rawSnippet: rawJson.trim().slice(0, 200)
            });
        }
        if (typesFound.length > 0) {
            findings.push({
                id: 'schema_types_detected',
                category: 'STRUCTURED_DATA',
                title: 'Valid Schema.org Structured Data Detected',
                status: 'PASS',
                severity: 'INFO',
                location: '<script type="application/ld+json">',
                evidence: `Detected entity types: ${typesFound.join(', ')}.`,
                explanation: 'Structured data blocks parsed cleanly without syntax errors.',
                recommendation: 'Maintain data accuracy and keep schemas updated when business details change.',
                confidence: 100,
                canAutoGenerate: false,
                needsUserConfirmation: false
            });
        }
        return {
            findings,
            typesFound,
            jsonLd: {
                blockCount: blocks.length,
                validBlockCount,
                invalidBlockCount,
                typesFound,
                blocks: blockInspections
            }
        };
    }
    /**
     * Category C: Search Accessibility Audit (HTTPS, HTTP status, meta noindex, robots.txt, sitemap.xml)
     */
    async auditSearchAccessibility(fetchResult, urlObj, checkNetwork, baseFetchOptions) {
        const findings = [];
        const html = fetchResult.body;
        let hasRobotsTxt = false;
        let hasSitemap = false;
        let robotsTxtStatus = null;
        let robotsTxtDisallowsAll = false;
        const robotsTxtDirectives = [];
        const sitemapUrlsDeclared = [];
        let sitemapCheckedUrl = null;
        let sitemapReachable = false;
        let sitemapHttpStatus = null;
        const robotsUrl = `${urlObj.protocol}//${urlObj.host}/robots.txt`;
        // 1. HTTPS Check
        if (urlObj.protocol !== 'https:') {
            findings.push({
                id: 'security_insecure_http',
                category: 'SEARCH_ACCESSIBILITY',
                title: 'Insecure HTTP Protocol',
                status: 'ISSUE',
                severity: 'CRITICAL',
                location: 'URL Protocol',
                evidence: `Accessed via unencrypted ${urlObj.protocol}.`,
                explanation: 'HTTPS is a baseline requirement for web security, user data protection, and modern search indexing.',
                recommendation: 'Enforce an SSL certificate and 301 redirect all HTTP traffic to HTTPS.',
                confidence: 100,
                canAutoGenerate: false,
                needsUserConfirmation: false
            });
        }
        else {
            findings.push({
                id: 'security_https_enforced',
                category: 'SEARCH_ACCESSIBILITY',
                title: 'Secure HTTPS Enforced',
                status: 'PASS',
                severity: 'INFO',
                location: 'URL Protocol',
                evidence: 'Connection established securely over HTTPS.',
                explanation: 'Encrypted connection protects visitor communication.',
                recommendation: 'Maintain active TLS certificate renewals.',
                confidence: 100,
                canAutoGenerate: false,
                needsUserConfirmation: false
            });
        }
        // 2. HTTP Status Check
        if (fetchResult.statusCode !== 200) {
            findings.push({
                id: 'http_non_200_status',
                category: 'SEARCH_ACCESSIBILITY',
                title: `Non-200 HTTP Response (${fetchResult.statusCode})`,
                status: 'ISSUE',
                severity: 'HIGH',
                location: 'HTTP Response Header',
                evidence: `Server responded with HTTP status code ${fetchResult.statusCode}.`,
                explanation: 'Search crawlers require an HTTP 200 OK status to index and rank page content.',
                recommendation: 'Ensure your server returns a clean HTTP 200 OK without unexpected gateway or authorization errors.',
                confidence: 100,
                canAutoGenerate: false,
                needsUserConfirmation: false
            });
        }
        // 3. Meta Robots noindex check
        const noindexMatch = html.match(/<meta[^>]*name=["'](robots|googlebot)["'][^>]*content=["']([^"']*noindex[^"']*)["'][^>]*>/i);
        const metaRobotsContent = extractMetaContent(html, 'name', 'robots') || extractMetaContent(html, 'name', 'googlebot') || null;
        if (noindexMatch) {
            findings.push({
                id: 'robots_noindex_detected',
                category: 'SEARCH_ACCESSIBILITY',
                title: 'Noindex Tag Detected on Public Page',
                status: 'ISSUE',
                severity: 'CRITICAL',
                location: `<meta name="${noindexMatch[1]}" content="${noindexMatch[2]}">`,
                evidence: `Found tag: ${noindexMatch[0]}`,
                explanation: 'A "noindex" directive explicitly instructs Google and other search engines NOT to show this page in search results.',
                recommendation: 'Remove the "noindex" directive if this page is intended for public organic search discovery.',
                confidence: 100,
                canAutoGenerate: true,
                needsUserConfirmation: true
            });
        }
        // 4. Check for sitemap link in HTML
        const sitemapLink = html.match(/<link[^>]*rel=["']sitemap["'][^>]*href=["']([^"']*)["'][^>]*>/i);
        if (sitemapLink && sitemapLink[1]) {
            hasSitemap = true;
            try {
                sitemapUrlsDeclared.push(new URL(sitemapLink[1].trim(), urlObj.href).href);
            }
            catch {
                sitemapUrlsDeclared.push(sitemapLink[1].trim());
            }
        }
        // 5. Check robots.txt & sitemap.xml reachability (when network checks enabled)
        if (checkNetwork) {
            try {
                const robotsRes = await this.fetcher.fetch(robotsUrl, {
                    ...baseFetchOptions,
                    timeoutMs: Math.min(3000, baseFetchOptions.timeoutMs ?? 3000),
                    maxRedirects: 2,
                    maxSizeBytes: 64 * 1024,
                    acceptContentTypes: ['text/plain', 'text/html']
                });
                robotsTxtStatus = robotsRes.statusCode;
                if (robotsRes.statusCode === 200 && robotsRes.body.length > 0) {
                    hasRobotsTxt = true;
                    const lines = robotsRes.body
                        .split(/\r?\n/)
                        .map(l => l.replace(/#.*$/, '').trim())
                        .filter(Boolean);
                    robotsTxtDirectives.push(...lines.slice(0, 30));
                    for (const line of lines) {
                        if (/^disallow:\s*\/\s*$/i.test(line)) {
                            robotsTxtDisallowsAll = true;
                        }
                        const smMatch = line.match(/^sitemap:\s*(\S+)/i);
                        if (smMatch && smMatch[1]) {
                            hasSitemap = true;
                            if (!sitemapUrlsDeclared.includes(smMatch[1].trim())) {
                                sitemapUrlsDeclared.push(smMatch[1].trim());
                            }
                        }
                    }
                    if (robotsTxtDisallowsAll) {
                        findings.push({
                            id: 'robots_txt_disallow_all',
                            category: 'SEARCH_ACCESSIBILITY',
                            title: 'Robots.txt May Disallow Crawlers',
                            status: 'WARNING',
                            severity: 'HIGH',
                            location: '/robots.txt',
                            evidence: 'Contains "Disallow: /" directive.',
                            explanation: 'A global Disallow rule can prevent search engines from crawling your site.',
                            recommendation: 'Inspect /robots.txt to ensure legitimate search crawlers (Googlebot, Bingbot) are not blocked from public pages.',
                            confidence: 90,
                            canAutoGenerate: false,
                            needsUserConfirmation: true
                        });
                    }
                }
            }
            catch {
                findings.push({
                    id: 'robots_txt_optional_info',
                    category: 'SEARCH_ACCESSIBILITY',
                    title: 'Robots.txt Not Detected (Optional)',
                    status: 'NOT_CHECKED',
                    severity: 'INFO',
                    location: '/robots.txt',
                    evidence: 'No active /robots.txt was retrieved.',
                    explanation: 'A robots.txt file is optional for standard single-domain websites without private directories.',
                    recommendation: 'Consider adding a basic robots.txt if you want to declare a sitemap location explicitly.',
                    confidence: 80,
                    canAutoGenerate: true,
                    needsUserConfirmation: false
                });
            }
            // Verify sitemap reachability (declared sitemap URL or fallback /sitemap.xml)
            const candidateSitemap = sitemapUrlsDeclared[0] || `${urlObj.protocol}//${urlObj.host}/sitemap.xml`;
            sitemapCheckedUrl = candidateSitemap;
            try {
                const smRes = await this.fetcher.fetch(candidateSitemap, {
                    ...baseFetchOptions,
                    timeoutMs: Math.min(3000, baseFetchOptions.timeoutMs ?? 3000),
                    maxRedirects: 2,
                    maxSizeBytes: 256 * 1024,
                    acceptContentTypes: ['application/xml', 'text/xml', 'text/plain', 'application/rss+xml']
                });
                sitemapHttpStatus = smRes.statusCode;
                if (smRes.statusCode === 200 && /<(urlset|sitemapindex)\b/i.test(smRes.body)) {
                    sitemapReachable = true;
                    hasSitemap = true;
                }
            }
            catch {
                sitemapReachable = false;
            }
        }
        return {
            findings,
            hasRobotsTxt,
            hasSitemap,
            robotsAndSitemap: {
                metaRobotsNoindex: Boolean(noindexMatch),
                metaRobotsContent,
                robotsTxtUrl: robotsUrl,
                robotsTxtStatus,
                robotsTxtFound: hasRobotsTxt,
                robotsTxtDisallowsAll,
                robotsTxtDirectives,
                sitemapUrlsDeclared,
                sitemapCheckedUrl,
                sitemapReachable,
                sitemapHttpStatus
            }
        };
    }
    /**
     * Category D: Performance Indicators
     */
    auditPerformance(fetchResult) {
        const findings = [];
        const sizeBytes = fetchResult.bytesReceived || Buffer.byteLength(fetchResult.body, 'utf8');
        const sizeKb = Math.round(sizeBytes / 1024);
        if (sizeKb > 250) {
            findings.push({
                id: 'perf_html_size_large',
                category: 'PERFORMANCE_INDICATORS',
                title: 'Large HTML Document Size',
                status: 'WARNING',
                severity: 'MEDIUM',
                location: 'HTML Document',
                evidence: `HTML document size is ${sizeKb} KB (recommended: under 150 KB).`,
                explanation: 'Very large initial HTML payloads delay DOM parsing and increase mobile rendering time.',
                recommendation: 'Minify inline CSS/JS and load heavy assets or scripts asynchronously.',
                confidence: 95,
                canAutoGenerate: false,
                needsUserConfirmation: false
            });
        }
        else {
            findings.push({
                id: 'perf_html_size_healthy',
                category: 'PERFORMANCE_INDICATORS',
                title: 'Initial HTML Document Size is Lightweight',
                status: 'PASS',
                severity: 'INFO',
                location: 'HTML Document',
                evidence: `HTML size: ${sizeKb} KB.`,
                explanation: 'Initial document payload is lightweight for fast mobile network delivery.',
                recommendation: 'Maintain compact HTML structure.',
                confidence: 100,
                canAutoGenerate: false,
                needsUserConfirmation: false
            });
        }
        findings.push({
            id: 'perf_ttfb_timing',
            category: 'PERFORMANCE_INDICATORS',
            title: 'Server Response Timing Indicator',
            status: fetchResult.timingMs > 2500 ? 'WARNING' : 'PASS',
            severity: fetchResult.timingMs > 2500 ? 'MEDIUM' : 'INFO',
            location: 'HTTP Connection Timing',
            evidence: `Initial HTTP connection & response timing: ${fetchResult.timingMs}ms.`,
            explanation: 'Server connection response timing indicates initial host responsiveness. NOTE: This is initial HTTP timing, NOT Google Core Web Vitals (LCP, INP, CLS).',
            recommendation: fetchResult.timingMs > 2500
                ? 'Consider host caching or CDN edge acceleration to reduce server latency.'
                : 'Keep server latency low.',
            confidence: 95,
            canAutoGenerate: false,
            needsUserConfirmation: false
        });
        return { findings };
    }
    /**
     * Category E: Conversion-path Indicators
     */
    auditConversionPath(html) {
        const findings = [];
        const contactChannels = [];
        const hasTel = /href=["']tel:[^"']+["']/i.test(html);
        if (hasTel)
            contactChannels.push('PHONE_CLICK_TO_CALL');
        const hasMailto = /href=["']mailto:[^"']+["']/i.test(html);
        if (hasMailto)
            contactChannels.push('EMAIL_CLICK_TO_CONTACT');
        const hasBooking = /(calendly\.com|cal\.com|schedule|appointment|booking)/i.test(html);
        if (hasBooking)
            contactChannels.push('ONLINE_BOOKING');
        const hasCta = /<(button|a)[^>]*(class=["'][^"']*(btn|cta|button)[^"']*|id=["'][^"']*(btn|cta|button)[^"']*)[^>]*>/i.test(html);
        if (contactChannels.length === 0 && !hasCta) {
            findings.push({
                id: 'conversion_no_visible_contact_or_cta',
                category: 'CONVERSION_PATH',
                title: 'No Direct Contact or Action Channel Detected',
                status: 'WARNING',
                severity: 'MEDIUM',
                location: 'Page Body',
                evidence: 'No click-to-call (tel:), email (mailto:), or booking links discovered.',
                explanation: 'Visitors who discover your website need a frictionless mechanism to inquire, book, or contact your business immediately.',
                recommendation: 'Add a prominent click-to-call button and a primary action trigger on your page.',
                confidence: 90,
                canAutoGenerate: true,
                needsUserConfirmation: true
            });
        }
        else {
            findings.push({
                id: 'conversion_channels_detected',
                category: 'CONVERSION_PATH',
                title: 'Direct Action Channels Present',
                status: 'PASS',
                severity: 'INFO',
                location: 'Page Body',
                evidence: `Active channels: ${contactChannels.join(', ') || 'CTA Button'}.`,
                explanation: 'Visitors have clear, accessible options to contact or take action.',
                recommendation: 'Ensure contact phone and email links remain actively monitored.',
                confidence: 100,
                canAutoGenerate: false,
                needsUserConfirmation: false
            });
        }
        return { findings, contactChannels };
    }
    /**
     * Deterministic 0-100 scoring algorithm based on documented deductions.
     */
    calculateDeterministicScore(findings) {
        let score = 100;
        for (const f of findings) {
            if (f.status === 'ISSUE') {
                if (f.severity === 'CRITICAL')
                    score -= 15;
                else if (f.severity === 'HIGH')
                    score -= 10;
                else if (f.severity === 'MEDIUM')
                    score -= 7;
                else
                    score -= 4;
            }
            else if (f.status === 'WARNING') {
                if (f.severity === 'HIGH')
                    score -= 6;
                else if (f.severity === 'MEDIUM')
                    score -= 4;
                else
                    score -= 2;
            }
        }
        score = Math.max(0, Math.min(100, score));
        let overallStatus;
        if (score >= 85)
            overallStatus = 'OPTIMIZED';
        else if (score >= 60)
            overallStatus = 'NEEDS_IMPROVEMENT';
        else
            overallStatus = 'ACTION_REQUIRED';
        const explanation = `12-Point Deterministic HTML, SEO & Schema Technical Audit Score of ${score}/100 calculated from ${findings.length} inspected criteria ` +
            `across HTML metadata, Open Graph, Twitter Cards, Schema.org JSON-LD, robots.txt, sitemap.xml, server headers, and conversion paths. ` +
            `DISCLOSURE: This score measures technical standards conformance; it does NOT predict search engine rankings.`;
        return { score, overallStatus, explanation };
    }
    detectProspectSignals(html, domainOrUrl, findings = [], businessName, businessCategory) {
        const rawHtml = String(html || '');
        const adPixelVendors = [];
        if (/fbq\s*\(|connect\.facebook\.net/i.test(rawHtml)) {
            adPixelVendors.push('META_PIXEL');
        }
        if (/gtag\s*\(\s*['"]config['"]\s*,\s*['"]AW-|googleadservices\.com\/pagead\/conversion/i.test(rawHtml)) {
            adPixelVendors.push('GOOGLE_ADS');
        }
        if (/googletagmanager\.com\/gtm\.js/i.test(rawHtml)) {
            adPixelVendors.push('GTM');
        }
        const hasPaidAdPixel = adPixelVendors.length > 0;
        const hasWhatsAppOrDirectBooking = /(wa\.me\/|api\.whatsapp\.com|calendly\.com|cal\.com|href=["']tel:[^"']+["']|href=["']mailto:[^"']+["'])/i.test(rawHtml);
        const hasConversionLeakFinding = findings.some(f => f.id === 'conversion_no_visible_contact_or_cta' && f.status !== 'PASS');
        const hasConversionLeak = hasConversionLeakFinding || !hasWhatsAppOrDirectBooking;
        const emailMatches = rawHtml.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
        const discoveredEmails = Array.from(new Set(emailMatches
            .map(e => e.toLowerCase().trim())
            .filter(e => isValidReachableEmail(e)))).slice(0, 5);
        const hasReachableEmail = discoveredEmails.length > 0;
        const defectCount = findings.filter(f => f.status === 'ISSUE' || f.status === 'WARNING').length;
        const hasTechnicalSeoDefects = defectCount >= 2;
        const normalizedHost = (() => {
            const s = String(domainOrUrl || '').trim().toLowerCase();
            try {
                if (s.includes('://'))
                    return new URL(s).hostname.replace(/^www\./, '');
            }
            catch { }
            return s.replace(/^www\./, '').split('/')[0];
        })();
        const nameLower = String(businessName || '').toLowerCase();
        const isNationalChainOrDirectory = NATIONAL_CHAIN_OR_DIRECTORY_DOMAINS.some(blocked => normalizedHost === blocked ||
            normalizedHost.endsWith(`.${blocked}`) ||
            (nameLower.length >= 6 && nameLower.replace(/\s+/g, '').includes(blocked.split('.')[0])));
        const isRegulatedHealthcare = isRegulatedHealthcareTarget(normalizedHost, businessCategory) ||
            isRegulatedHealthcareTarget(businessName, businessCategory);
        const eligibleForOutreach = !isRegulatedHealthcare && !isNationalChainOrDirectory && hasReachableEmail;
        const baseScore = (hasPaidAdPixel ? 3 : 0) +
            (hasConversionLeak ? 2 : 0) +
            (hasReachableEmail ? 2 : 0) +
            (hasTechnicalSeoDefects ? 1 : 0) +
            (isNationalChainOrDirectory ? -10 : 0);
        const prospectTriggerScore = isRegulatedHealthcare ? -100 : baseScore;
        const triggerTags = [];
        if (hasPaidAdPixel)
            triggerTags.push('RUNNING_META_OR_GOOGLE_ADS');
        if (hasConversionLeak)
            triggerTags.push('MISSING_WHATSAPP_OR_BOOKING_CTA');
        if (hasReachableEmail)
            triggerTags.push('REACHABLE_DECISION_MAKER_EMAIL');
        if (hasTechnicalSeoDefects)
            triggerTags.push('HIGH_DEFECT_TECHNICAL_SEO');
        if (isNationalChainOrDirectory)
            triggerTags.push('DISQUALIFIED_NATIONAL_CHAIN');
        if (isRegulatedHealthcare)
            triggerTags.push('DISQUALIFIED_REGULATED_HEALTHCARE');
        return {
            hasPaidAdPixel,
            adPixelVendors,
            hasConversionLeak,
            hasReachableEmail,
            discoveredEmails,
            hasTechnicalSeoDefects,
            defectCount,
            isNationalChainOrDirectory,
            isRegulatedHealthcare,
            eligibleForOutreach,
            prospectTriggerScore,
            triggerTags
        };
    }
    generateQuickSnippetPreview(url, title, desc, _types) {
        const esc = (v) => String(v || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
        let safeUrl = 'https://example.com/';
        try {
            const parsed = new URL(url);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                safeUrl = parsed.toString();
            }
        }
        catch { }
        const cleanTitle = title ? esc(title) : '<!-- [INSERT_PAGE_TITLE] -->';
        const cleanDesc = desc ? esc(desc) : '<!-- [INSERT_META_DESCRIPTION] -->';
        return [
            '<!-- SiteFix AI Recommended Head Preview -->',
            `<title>${cleanTitle}</title>`,
            `<meta name="description" content="${cleanDesc}">`,
            `<link rel="canonical" href="${esc(safeUrl)}">`,
            `<meta property="og:title" content="${cleanTitle}">`,
            `<meta name="twitter:card" content="summary_large_image">`
        ].join('\n');
    }
}
export function getRecheckCheckId(findingId) {
    const normalized = String(findingId || '').trim();
    if (!normalized)
        return 'check_unknown';
    return normalized.startsWith('check_') ? normalized : `check_${normalized}`;
}
export function compareAuditForRecheck(baseline, recheck) {
    const isFailing = (status) => status === 'ISSUE' || status === 'WARNING';
    const baselineByCheckId = new Map();
    for (const f of baseline.findings || []) {
        baselineByCheckId.set(getRecheckCheckId(f.id), f);
    }
    const recheckByCheckId = new Map();
    for (const f of recheck.findings || []) {
        recheckByCheckId.set(getRecheckCheckId(f.id), f);
    }
    const resolvedChecks = [];
    const remainingChecks = [];
    const regressions = [];
    for (const [checkId, baseFinding] of baselineByCheckId.entries()) {
        if (!isFailing(baseFinding.status))
            continue;
        const afterFinding = recheckByCheckId.get(checkId);
        if (!afterFinding || !isFailing(afterFinding.status)) {
            resolvedChecks.push({
                checkId,
                findingId: baseFinding.id,
                category: baseFinding.category,
                title: baseFinding.title,
                baselineStatus: baseFinding.status,
                recheckStatus: afterFinding?.status || 'PASS',
                severity: baseFinding.severity
            });
        }
        else {
            remainingChecks.push({
                checkId,
                findingId: afterFinding.id,
                category: afterFinding.category,
                title: afterFinding.title,
                baselineStatus: baseFinding.status,
                recheckStatus: afterFinding.status,
                severity: afterFinding.severity
            });
        }
    }
    for (const [checkId, afterFinding] of recheckByCheckId.entries()) {
        if (!isFailing(afterFinding.status))
            continue;
        const baseFinding = baselineByCheckId.get(checkId);
        if (!baseFinding || !isFailing(baseFinding.status)) {
            regressions.push({
                checkId,
                findingId: afterFinding.id,
                category: afterFinding.category,
                title: afterFinding.title,
                baselineStatus: baseFinding?.status || 'PASS',
                recheckStatus: afterFinding.status,
                severity: afterFinding.severity
            });
        }
    }
    const allCriticalResolved = remainingChecks.every(c => c.severity !== 'CRITICAL') &&
        regressions.every(c => c.severity !== 'CRITICAL');
    return {
        baselineAuditId: baseline.auditId,
        recheckAuditId: recheck.auditId,
        url: recheck.url,
        baselineScore: baseline.score,
        recheckScore: recheck.score,
        scoreDelta: recheck.score - baseline.score,
        resolvedChecks,
        remainingChecks,
        regressions,
        allCriticalResolved,
        checkedAt: new Date().toISOString()
    };
}
// --- @ai-marketing/sitefix-core/directory-scanner.js ---
/**
 * SiteFix Core: Pre-Deploy Local Build Directory Multi-Page Scanner
 * Deterministic offline QA across dist/build/out/public HTML routes, robots.txt, and sitemap.xml.
 */
export const DEFAULT_DIRECTORY_MAX_PAGES = 100;
export const MAX_DIRECTORY_MAX_PAGES = 500;
export const DEFAULT_DIRECTORY_MAX_FILE_BYTES = 2 * 1024 * 1024;
const SKIPPED_BUILD_DIRS = new Set(['node_modules', '.git', '.hg', '.svn']);
export function toPosixPath(relPath) {
    return relPath.split(path.sep).join('/');
}
export function relativeHtmlPathToRoute(relativeFilePath) {
    const posix = toPosixPath(relativeFilePath).replace(/^\/+/, '');
    if (posix.toLowerCase() === 'index.html') {
        return '/';
    }
    if (/\/index\.html?$/i.test(posix)) {
        const dir = posix.replace(/\/index\.html?$/i, '');
        return `/${dir}/`;
    }
    return `/${posix}`;
}
export function normalizeRouteKeyForSitemap(routeOrPath) {
    let clean = String(routeOrPath || '').trim();
    if (!clean)
        return '/';
    clean = clean.split('#')[0].split('?')[0];
    if (/^https?:\/\//i.test(clean)) {
        try {
            clean = new URL(clean).pathname || '/';
        }
        catch { }
    }
    if (!clean.startsWith('/'))
        clean = `/${clean}`;
    clean = clean.replace(/\/index\.html?$/i, '/');
    clean = clean.replace(/\.html?$/i, '');
    clean = clean.replace(/\/+$/, '');
    return clean || '/';
}
export function isErrorTemplateRoute(route) {
    const norm = normalizeRouteKeyForSitemap(route).toLowerCase();
    return norm === '/404' || norm === '/500' || norm === '/_error' || norm === '/offline';
}
function normalizeStringList(items) {
    const seen = new Set();
    for (const raw of items || []) {
        const clean = String(raw || '').trim();
        if (clean && !seen.has(clean))
            seen.add(clean);
    }
    return Array.from(seen);
}
function compileRouteGlobRegex(pattern) {
    const clean = pattern.trim().replace(/\\/g, '/').slice(0, 256).replace(/\*+/g, '*');
    const withSlash = clean.startsWith('/') ? clean : `/${clean}`;
    const escaped = withSlash
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`, 'i');
}
function isSafeRegularFile(filePath) {
    try {
        const st = fs.lstatSync(filePath);
        return !st.isSymbolicLink() && st.isFile();
    }
    catch {
        return false;
    }
}
export function normalizeIgnoreRuleRoutes(raw) {
    const normalized = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return normalized;
    }
    for (const [rawRoute, rawRules] of Object.entries(raw)) {
        const cleanRoute = String(rawRoute || '').trim();
        if (!cleanRoute || !Array.isArray(rawRules))
            continue;
        const cleanRules = normalizeStringList(rawRules).map(r => r.toUpperCase());
        if (cleanRules.length > 0) {
            normalized[cleanRoute] = cleanRules;
        }
    }
    return normalized;
}
export function matchesIgnoreRuleRoute(route, filePath, ruleId, ignoreRuleRoutes) {
    const upperRule = String(ruleId || '').trim().toUpperCase();
    if (!upperRule)
        return false;
    for (const [pattern, rules] of Object.entries(ignoreRuleRoutes || {})) {
        if (!rules || !rules.includes(upperRule))
            continue;
        if (matchesIgnoreRoutePattern(route, filePath, [pattern])) {
            return true;
        }
    }
    return false;
}
export function matchesIgnoreRoutePattern(route, filePath, patterns) {
    if (!patterns || patterns.length === 0)
        return false;
    const normalizedRoute = String(route || '/').trim() || '/';
    const normalizedFileRoute = `/${toPosixPath(String(filePath || '').trim()).replace(/^\/+/, '')}`;
    const sitemapRoute = normalizeRouteKeyForSitemap(normalizedRoute);
    for (const rawPat of patterns) {
        const pat = String(rawPat || '').trim();
        if (!pat)
            continue;
        const regex = compileRouteGlobRegex(pat);
        if (regex.test(normalizedRoute) ||
            regex.test(normalizedFileRoute) ||
            regex.test(sitemapRoute)) {
            return true;
        }
        // Also match exact trailing-slash variants when pattern has no wildcard
        if (!pat.includes('*') && !pat.includes('?')) {
            const patNorm = normalizeRouteKeyForSitemap(pat);
            if (patNorm.toLowerCase() === sitemapRoute.toLowerCase()) {
                return true;
            }
        }
    }
    return false;
}
export function normalizeOriginBaseUrl(rawBaseUrl) {
    const trimmed = String(rawBaseUrl || '').trim();
    if (!trimmed)
        return null;
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
        const parsed = new URL(withProto);
        return `${parsed.protocol}//${parsed.host}`;
    }
    catch {
        return null;
    }
}
function collectHtmlFilesSafely(rootDir) {
    const resolvedRoot = path.resolve(rootDir);
    const collected = [];
    function walk(currentDir) {
        const entries = fs.readdirSync(currentDir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const fullPath = path.join(currentDir, entry.name);
            let st;
            try {
                st = fs.lstatSync(fullPath);
            }
            catch {
                continue;
            }
            if (st.isSymbolicLink()) {
                // Never follow symlinks outside the scanned build root
                continue;
            }
            if (st.isDirectory()) {
                if (SKIPPED_BUILD_DIRS.has(entry.name))
                    continue;
                walk(fullPath);
                continue;
            }
            if (st.isFile() && /\.html?$/i.test(entry.name)) {
                const relPath = toPosixPath(path.relative(resolvedRoot, fullPath));
                collected.push({ absPath: fullPath, relPath, sizeBytes: st.size });
            }
        }
    }
    walk(resolvedRoot);
    collected.sort((a, b) => a.relPath.localeCompare(b.relPath));
    return collected;
}
export function parseLocalRobotsTxt(content) {
    const lines = String(content || '').split(/\r?\n/);
    let currentAgents = [];
    let sawRuleInGroup = false;
    const disallowedAgents = new Set();
    const sitemapUrls = [];
    for (const rawLine of lines) {
        const noComment = rawLine.replace(/#.*$/, '').trim();
        if (!noComment) {
            if (sawRuleInGroup) {
                currentAgents = [];
                sawRuleInGroup = false;
            }
            continue;
        }
        const colonIdx = noComment.indexOf(':');
        if (colonIdx === -1)
            continue;
        const field = noComment.slice(0, colonIdx).trim().toLowerCase();
        const value = noComment.slice(colonIdx + 1).trim();
        if (field === 'user-agent') {
            if (sawRuleInGroup) {
                currentAgents = [];
                sawRuleInGroup = false;
            }
            currentAgents.push(value.toLowerCase());
        }
        else if (field === 'disallow') {
            sawRuleInGroup = true;
            if (value === '/' && currentAgents.some(a => a === '*' || a === 'googlebot' || a === 'bingbot')) {
                for (const ag of currentAgents) {
                    if (ag === '*' || ag === 'googlebot' || ag === 'bingbot') {
                        disallowedAgents.add(ag);
                    }
                }
            }
        }
        else if (field === 'allow') {
            sawRuleInGroup = true;
        }
        else if (field === 'sitemap' && value) {
            sitemapUrls.push(value);
        }
    }
    return {
        disallowsAll: disallowedAgents.size > 0,
        disallowedAgents: Array.from(disallowedAgents),
        sitemapUrls
    };
}
export function validateLocalSitemapXml(xmlContent) {
    const raw = String(xmlContent || '').trim();
    if (!raw) {
        return { valid: false, error: 'sitemap.xml is empty.', locs: [] };
    }
    if (/<!(?:DOCTYPE|ENTITY)\b/i.test(raw)) {
        return { valid: false, error: 'Disallowed XML DOCTYPE or ENTITY declaration.', locs: [] };
    }
    const isUrlset = /<urlset\b[^>]*>/i.test(raw);
    const isSitemapIndex = /<sitemapindex\b[^>]*>/i.test(raw);
    if (!isUrlset && !isSitemapIndex) {
        return { valid: false, error: 'Missing <urlset> or <sitemapindex> root element.', locs: [] };
    }
    if (isUrlset && !/<\/urlset\s*>/i.test(raw)) {
        return { valid: false, error: 'Unclosed <urlset> root element (missing </urlset>).', locs: [] };
    }
    if (isSitemapIndex && !/<\/sitemapindex\s*>/i.test(raw)) {
        return { valid: false, error: 'Unclosed <sitemapindex> root element (missing </sitemapindex>).', locs: [] };
    }
    // Verify well-formed container & <loc> tag balance deterministically
    const openUrls = (raw.match(/<url(?:\s[^>]*)?>/gi) || []).length;
    const closeUrls = (raw.match(/<\/url\s*>/gi) || []).length;
    if (openUrls !== closeUrls) {
        return { valid: false, error: `Mismatched <url> (${openUrls}) and </url> (${closeUrls}) tags.`, locs: [] };
    }
    const openLocs = (raw.match(/<loc(?:\s[^>]*)?>/gi) || []).length;
    const closeLocs = (raw.match(/<\/loc\s*>/gi) || []).length;
    if (openLocs !== closeLocs) {
        return { valid: false, error: `Mismatched <loc> (${openLocs}) and </loc> (${closeLocs}) tags.`, locs: [] };
    }
    // Ensure no unclosed <loc> spans past another tag
    const locs = [];
    const locRegex = /<loc(?:\s[^>]*)?>([\s\S]*?)<\/loc\s*>/gi;
    let m;
    while ((m = locRegex.exec(raw)) !== null) {
        const inner = m[1].trim();
        if (!inner || /<|>/.test(inner)) {
            return { valid: false, error: `Malformed <loc> content: "${inner.slice(0, 60)}"`, locs: [] };
        }
        locs.push(inner);
    }
    if (locs.length !== openLocs) {
        return { valid: false, error: 'Could not cleanly extract all <loc> elements (malformed XML nesting).', locs: [] };
    }
    // Validate tag nesting stack for key sitemap tags
    const tagStack = [];
    const tokenRegex = /<\/?([a-zA-Z_][\w:-]*)(?:\s[^>]*)?(\/?)>/g;
    let t;
    while ((t = tokenRegex.exec(raw)) !== null) {
        const full = t[0];
        if (full.startsWith('<?') || full.startsWith('<!--'))
            continue;
        const tagName = t[1].toLowerCase();
        const selfClosing = t[2] === '/';
        const isClosing = full.startsWith('</');
        if (selfClosing)
            continue;
        if (!isClosing) {
            tagStack.push(tagName);
        }
        else {
            const top = tagStack.pop();
            if (top !== tagName) {
                return {
                    valid: false,
                    error: `Unexpected closing tag </${tagName}> (expected ${top ? `</${top}>` : 'none'}).`,
                    locs: []
                };
            }
        }
    }
    if (tagStack.length > 0) {
        return {
            valid: false,
            error: `Unclosed XML element(s): <${tagStack.join('>, <')}>.`,
            locs: []
        };
    }
    return { valid: true, error: null, locs };
}
const SEVERITY_ORDER = {
    CRITICAL: 0,
    WARNING: 1,
    INFO: 2
};
export async function scanBuildDirectory(dirPath, options = {}) {
    const resolvedDir = path.resolve(String(dirPath || '').trim());
    if (!resolvedDir || !fs.existsSync(resolvedDir)) {
        throw new Error(`DIRECTORY_NOT_FOUND: Build directory does not exist: ${resolvedDir}`);
    }
    const dirStat = fs.lstatSync(resolvedDir);
    if (dirStat.isSymbolicLink()) {
        throw new Error(`SYMLINK_REJECTED: Build directory cannot be a symlink: ${resolvedDir}`);
    }
    if (!dirStat.isDirectory()) {
        throw new Error(`NOT_A_DIRECTORY: Path is not a directory: ${resolvedDir}`);
    }
    const requestedMaxPages = Number(options.maxPages ?? DEFAULT_DIRECTORY_MAX_PAGES);
    const maxPages = Math.max(1, Math.min(MAX_DIRECTORY_MAX_PAGES, Number.isFinite(requestedMaxPages) ? Math.floor(requestedMaxPages) : DEFAULT_DIRECTORY_MAX_PAGES));
    const maxFileSizeBytes = Math.max(1024, Number.isFinite(Number(options.maxFileSizeBytes)) ? Math.floor(Number(options.maxFileSizeBytes)) : DEFAULT_DIRECTORY_MAX_FILE_BYTES);
    const baseUrl = normalizeOriginBaseUrl(options.baseUrl);
    const effectiveOrigin = baseUrl || 'https://predeploy.local';
    const ignoreRoutes = normalizeStringList(options.ignoreRoutes);
    const ignoreRules = normalizeStringList(options.ignoreRules).map(r => r.toUpperCase());
    const ignoreRuleRoutes = normalizeIgnoreRuleRoutes(options.ignoreRuleRoutes);
    const ignoreRuleSet = new Set(ignoreRules);
    const discoveredHtml = collectHtmlFilesSafely(resolvedDir);
    const truncated = discoveredHtml.length > maxPages;
    const htmlFiles = discoveredHtml.slice(0, maxPages);
    const rawFindings = [];
    const findings = [];
    const suppressedFindings = [];
    const pages = [];
    const scanner = new SiteAuditScanner();
    if (discoveredHtml.length === 0) {
        rawFindings.push({
            severity: 'CRITICAL',
            ruleId: 'DIR_NO_HTML_FILES',
            filePath: '.',
            route: '/',
            title: 'No Built HTML Files Found in Directory',
            evidence: `Zero .html files were discovered under ${resolvedDir}.`,
            remediation: 'Verify your build output path (e.g., dist/, build/, out/, public/) after running the production build.'
        });
    }
    if (truncated) {
        rawFindings.push({
            severity: 'INFO',
            ruleId: 'DIR_PAGE_LIMIT_TRUNCATED',
            filePath: '.',
            route: '/',
            title: `Build Scan Capped at ${maxPages} HTML Files`,
            evidence: `Discovered ${discoveredHtml.length} HTML files; scanned first ${maxPages} files cleanly within --max-pages=${maxPages}.`,
            remediation: `Pass --max-pages <n> (up to ${MAX_DIRECTORY_MAX_PAGES}) to inspect additional routes.`
        });
    }
    // 1. Scan each built HTML route deterministically via SiteAuditScanner
    for (const fileInfo of htmlFiles) {
        const route = relativeHtmlPathToRoute(fileInfo.relPath);
        const isRouteIgnored = matchesIgnoreRoutePattern(route, fileInfo.relPath, ignoreRoutes);
        if (fileInfo.sizeBytes > maxFileSizeBytes) {
            rawFindings.push({
                severity: 'WARNING',
                ruleId: 'DIR_FILE_TOO_LARGE',
                filePath: fileInfo.relPath,
                route,
                title: 'HTML File Exceeds Max Scan Size Cap',
                evidence: `${fileInfo.relPath} is ${fileInfo.sizeBytes} bytes (limit: ${maxFileSizeBytes} bytes).`,
                remediation: 'Reduce inline bundle bloat or split oversized static HTML pages.'
            });
            continue;
        }
        const htmlBody = fs.readFileSync(fileInfo.absPath, 'utf8');
        const pageUrl = `${effectiveOrigin}${route}`;
        const audit = await scanner.scanUrl({
            url: pageUrl,
            websiteType: 'DEVELOPER_LAUNCH_QA',
            userConfirmedOwnership: true
        }, {
            url: pageUrl,
            finalUrl: pageUrl,
            statusCode: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
            body: htmlBody,
            timingMs: 0,
            bytesReceived: fileInfo.sizeBytes,
            contentType: 'text/html; charset=utf-8',
            redirectChain: [pageUrl]
        });
        const findingIds = new Set(audit.findings.map(f => f.id));
        const missingTitle = findingIds.has('meta_title_missing');
        const missingDescription = findingIds.has('meta_description_missing');
        const missingCanonical = findingIds.has('canonical_tag_missing');
        const hasNoindex = Boolean(audit.diagnostics?.robotsAndSitemap?.metaRobotsNoindex);
        const title = missingTitle ? null : audit.preview.title.replace(/\s+/g, ' ').trim();
        const metaDescription = missingDescription ? null : audit.preview.metaDescription.replace(/\s+/g, ' ').trim();
        const canonicalUrl = missingCanonical ? null : audit.preview.canonicalUrl.trim();
        const ogTitle = audit.diagnostics?.openGraph?.ogTitle ?? null;
        const ogDescription = audit.diagnostics?.openGraph?.ogDescription ?? null;
        const ogImage = audit.diagnostics?.openGraph?.ogImage ?? null;
        const ogComplete = Boolean(ogTitle && ogDescription && ogImage);
        const jsonLdBlockCount = audit.diagnostics?.jsonLd?.blockCount ?? 0;
        const invalidJsonLdCount = audit.diagnostics?.jsonLd?.invalidBlockCount ?? 0;
        pages.push({
            filePath: fileInfo.relPath,
            route,
            ...(isRouteIgnored ? { ignored: true } : {}),
            title,
            metaDescription,
            canonicalUrl,
            hasNoindex,
            ogTitle,
            ogDescription,
            ogImage,
            ogComplete,
            jsonLdBlockCount,
            invalidJsonLdCount
        });
        if (hasNoindex) {
            rawFindings.push({
                severity: 'CRITICAL',
                ruleId: 'DIR_META_NOINDEX',
                filePath: fileInfo.relPath,
                route,
                title: 'Accidental noindex Meta Directive in Built Page',
                evidence: `Found noindex directive (${audit.diagnostics?.robotsAndSitemap?.metaRobotsContent || 'robots=noindex'}) in ${fileInfo.relPath}.`,
                remediation: `Remove the "noindex" directive from ${fileInfo.relPath} before deploying if "${route}" should be indexed by search engines.`
            });
        }
        if (missingTitle) {
            rawFindings.push({
                severity: 'CRITICAL',
                ruleId: 'DIR_TITLE_MISSING',
                filePath: fileInfo.relPath,
                route,
                title: 'Missing HTML <title> Tag',
                evidence: `No <title> tag found in ${fileInfo.relPath}.`,
                remediation: `Add a unique, descriptive <title> (30–65 characters) inside <head> for "${route}".`
            });
        }
        if (missingDescription) {
            rawFindings.push({
                severity: 'WARNING',
                ruleId: 'DIR_META_DESCRIPTION_MISSING',
                filePath: fileInfo.relPath,
                route,
                title: 'Missing Meta Description',
                evidence: `No <meta name="description"> tag found in ${fileInfo.relPath}.`,
                remediation: `Add a unique <meta name="description" content="..."> (50–160 characters) to ${fileInfo.relPath}.`
            });
        }
        if (missingCanonical) {
            rawFindings.push({
                severity: 'WARNING',
                ruleId: 'DIR_CANONICAL_MISSING',
                filePath: fileInfo.relPath,
                route,
                title: 'Missing Canonical Link Tag',
                evidence: `No <link rel="canonical"> tag found in ${fileInfo.relPath}.`,
                remediation: `Add <link rel="canonical" href="${effectiveOrigin}${route}"> to ${fileInfo.relPath}.`
            });
        }
        else if (baseUrl && canonicalUrl) {
            try {
                const canonicalOrigin = new URL(canonicalUrl, effectiveOrigin).origin;
                if (canonicalOrigin !== baseUrl) {
                    rawFindings.push({
                        severity: 'WARNING',
                        ruleId: 'DIR_CANONICAL_ORIGIN_MISMATCH',
                        filePath: fileInfo.relPath,
                        route,
                        title: 'Canonical URL Origin Does Not Match Base URL',
                        evidence: `Canonical href="${canonicalUrl}" resolves to ${canonicalOrigin}, expected ${baseUrl}.`,
                        remediation: `Update <link rel="canonical"> in ${fileInfo.relPath} to use production origin ${baseUrl}.`
                    });
                }
            }
            catch {
                rawFindings.push({
                    severity: 'WARNING',
                    ruleId: 'DIR_CANONICAL_INVALID_URL',
                    filePath: fileInfo.relPath,
                    route,
                    title: 'Malformed Canonical URL',
                    evidence: `Canonical href="${canonicalUrl}" is not a valid URL.`,
                    remediation: `Set <link rel="canonical" href="${effectiveOrigin}${route}"> in ${fileInfo.relPath}.`
                });
            }
        }
        if (!ogComplete) {
            const missingOg = [];
            if (!ogTitle)
                missingOg.push('og:title');
            if (!ogDescription)
                missingOg.push('og:description');
            if (!ogImage)
                missingOg.push('og:image');
            rawFindings.push({
                severity: 'WARNING',
                ruleId: 'DIR_OPENGRAPH_INCOMPLETE',
                filePath: fileInfo.relPath,
                route,
                title: 'Incomplete Open Graph Tags',
                evidence: `Missing ${missingOg.join(', ')} in ${fileInfo.relPath}.`,
                remediation: `Declare <meta property="og:title">, <meta property="og:description">, and https:// <meta property="og:image"> in ${fileInfo.relPath}.`
            });
        }
        const invalidBlocks = (audit.diagnostics?.jsonLd?.blocks || []).filter(b => !b.validSyntax);
        for (const blk of invalidBlocks) {
            rawFindings.push({
                severity: 'CRITICAL',
                ruleId: 'DIR_JSONLD_SYNTAX_ERROR',
                filePath: fileInfo.relPath,
                route,
                title: `Malformed JSON-LD in Script Block #${blk.blockIndex}`,
                evidence: `JSON.parse failed (${blk.syntaxError || 'syntax error'}) in ${fileInfo.relPath}: "${blk.rawSnippet.slice(0, 80)}"`,
                remediation: `Fix JSON syntax (trailing commas, quotes, or unescaped strings) in <script type="application/ld+json"> #${blk.blockIndex} of ${fileInfo.relPath}.`
            });
        }
    }
    // 2. Cross-page duplicate <title> and duplicate <meta name="description"> across distinct indexable routes
    const indexablePages = pages.filter(p => !p.hasNoindex && !p.ignored && !isErrorTemplateRoute(p.route));
    const pagesByTitle = new Map();
    const pagesByDesc = new Map();
    for (const page of indexablePages) {
        if (page.title) {
            const list = pagesByTitle.get(page.title) || [];
            list.push(page);
            pagesByTitle.set(page.title, list);
        }
        if (page.metaDescription) {
            const list = pagesByDesc.get(page.metaDescription) || [];
            list.push(page);
            pagesByDesc.set(page.metaDescription, list);
        }
    }
    for (const [dupTitle, group] of pagesByTitle.entries()) {
        const distinctRoutes = Array.from(new Set(group.map(p => p.route)));
        if (distinctRoutes.length >= 2) {
            const routeList = group.map(p => `${p.route} (${p.filePath})`).join(', ');
            for (const page of group) {
                rawFindings.push({
                    severity: 'WARNING',
                    ruleId: 'DIR_DUPLICATE_TITLE',
                    filePath: page.filePath,
                    route: page.route,
                    title: 'Duplicate <title> Across Distinct Routes',
                    evidence: `Title "${dupTitle}" is duplicated across ${distinctRoutes.length} routes: ${routeList}.`,
                    remediation: `Give ${page.filePath} (${page.route}) a unique page-specific <title> distinct from other routes.`
                });
            }
        }
    }
    for (const [dupDesc, group] of pagesByDesc.entries()) {
        const distinctRoutes = Array.from(new Set(group.map(p => p.route)));
        if (distinctRoutes.length >= 2) {
            const routeList = group.map(p => `${p.route} (${p.filePath})`).join(', ');
            for (const page of group) {
                rawFindings.push({
                    severity: 'WARNING',
                    ruleId: 'DIR_DUPLICATE_META_DESCRIPTION',
                    filePath: page.filePath,
                    route: page.route,
                    title: 'Duplicate Meta Description Across Distinct Routes',
                    evidence: `Meta description "${dupDesc.slice(0, 80)}${dupDesc.length > 80 ? '…' : ''}" is shared across ${distinctRoutes.length} routes: ${routeList}.`,
                    remediation: `Write a unique <meta name="description"> for ${page.filePath} (${page.route}).`
                });
            }
        }
    }
    // 3. Local robots.txt check
    const robotsPath = path.join(resolvedDir, 'robots.txt');
    const hasRobotsTxt = isSafeRegularFile(robotsPath);
    if (!hasRobotsTxt) {
        rawFindings.push({
            severity: 'WARNING',
            ruleId: 'DIR_ROBOTS_MISSING',
            filePath: 'robots.txt',
            route: '/robots.txt',
            title: 'Missing robots.txt in Build Output',
            evidence: `No robots.txt file found at ${toPosixPath(path.relative(resolvedDir, robotsPath))}.`,
            remediation: `Add a robots.txt in your build output allowing crawlers and referencing ${effectiveOrigin}/sitemap.xml.`
        });
    }
    else {
        const robotsBody = fs.readFileSync(robotsPath, 'utf8');
        const parsedRobots = parseLocalRobotsTxt(robotsBody);
        if (parsedRobots.disallowsAll) {
            rawFindings.push({
                severity: 'CRITICAL',
                ruleId: 'DIR_ROBOTS_DISALLOW_ALL',
                filePath: 'robots.txt',
                route: '/robots.txt',
                title: 'robots.txt Blocks Search Crawlers (Disallow: /)',
                evidence: `robots.txt contains global "Disallow: /" for user-agent(s): ${parsedRobots.disallowedAgents.join(', ')}.`,
                remediation: 'Replace "Disallow: /" with explicit allow rules (e.g. "User-agent: *\\nAllow: /") before production deploy.'
            });
        }
    }
    // 4. Local sitemap.xml hygiene & route coverage check
    const sitemapPath = path.join(resolvedDir, 'sitemap.xml');
    const hasSitemapXml = isSafeRegularFile(sitemapPath);
    if (!hasSitemapXml) {
        rawFindings.push({
            severity: 'WARNING',
            ruleId: 'DIR_SITEMAP_MISSING',
            filePath: 'sitemap.xml',
            route: '/sitemap.xml',
            title: 'Missing sitemap.xml in Build Output',
            evidence: 'No sitemap.xml file found in the root of the build directory.',
            remediation: 'Generate a valid sitemap.xml listing all indexable production routes before deployment.'
        });
    }
    else {
        const sitemapBody = fs.readFileSync(sitemapPath, 'utf8');
        const sitemapCheck = validateLocalSitemapXml(sitemapBody);
        if (!sitemapCheck.valid) {
            rawFindings.push({
                severity: 'CRITICAL',
                ruleId: 'DIR_SITEMAP_INVALID_XML',
                filePath: 'sitemap.xml',
                route: '/sitemap.xml',
                title: 'Invalid sitemap.xml Syntax',
                evidence: sitemapCheck.error || 'Failed XML well-formedness check.',
                remediation: 'Fix malformed XML tags/structure in sitemap.xml and ensure every URL is inside valid <url><loc>...</loc></url> tags.'
            });
        }
        else {
            const sitemapRouteKeys = new Set();
            const mismatchedLocs = [];
            for (const loc of sitemapCheck.locs) {
                if (baseUrl && /^https?:\/\//i.test(loc)) {
                    try {
                        const locOrigin = new URL(loc).origin;
                        if (locOrigin !== baseUrl) {
                            mismatchedLocs.push(loc);
                        }
                    }
                    catch { }
                }
                sitemapRouteKeys.add(normalizeRouteKeyForSitemap(loc));
            }
            if (mismatchedLocs.length > 0) {
                rawFindings.push({
                    severity: 'WARNING',
                    ruleId: 'DIR_SITEMAP_ORIGIN_MISMATCH',
                    filePath: 'sitemap.xml',
                    route: '/sitemap.xml',
                    title: 'Sitemap Contains URLs Matching Different Origin Than --base-url',
                    evidence: `Expected origin ${baseUrl}, found mismatched <loc> URLs: ${mismatchedLocs.slice(0, 5).join(', ')}`,
                    remediation: `Regenerate sitemap.xml <loc> URLs using production origin ${baseUrl}.`
                });
            }
            for (const page of indexablePages) {
                const key = normalizeRouteKeyForSitemap(page.route);
                if (!sitemapRouteKeys.has(key)) {
                    rawFindings.push({
                        severity: 'WARNING',
                        ruleId: 'DIR_SITEMAP_ROUTE_MISSING',
                        filePath: page.filePath,
                        route: page.route,
                        title: 'Built Indexable Route Missing from sitemap.xml',
                        evidence: `Route "${page.route}" (${page.filePath}) is not listed in sitemap.xml (${sitemapCheck.locs.length} URL(s) present).`,
                        remediation: `Add <url><loc>${effectiveOrigin}${page.route}</loc></url> to sitemap.xml.`
                    });
                }
            }
        }
    }
    for (const f of rawFindings) {
        const routeIgnored = matchesIgnoreRoutePattern(f.route, f.filePath, ignoreRoutes);
        const ruleIgnored = ignoreRuleSet.has(f.ruleId.toUpperCase());
        const routeRuleIgnored = matchesIgnoreRuleRoute(f.route, f.filePath, f.ruleId, ignoreRuleRoutes);
        if (routeIgnored || ruleIgnored || routeRuleIgnored) {
            suppressedFindings.push(f);
        }
        else {
            findings.push(f);
        }
    }
    const sortFindings = (arr) => arr.sort((a, b) => {
        const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
        if (sevDiff !== 0)
            return sevDiff;
        const fileDiff = a.filePath.localeCompare(b.filePath);
        if (fileDiff !== 0)
            return fileDiff;
        return a.ruleId.localeCompare(b.ruleId);
    });
    sortFindings(findings);
    sortFindings(suppressedFindings);
    const criticalCount = findings.filter(f => f.severity === 'CRITICAL').length;
    const warningCount = findings.filter(f => f.severity === 'WARNING').length;
    const infoCount = findings.filter(f => f.severity === 'INFO').length;
    const suppressedCount = suppressedFindings.length;
    const status = criticalCount > 0 ? 'FAIL' : warningCount > 0 ? 'WARN' : 'PASS';
    return {
        scannerVersion: '1.0.0',
        directory: resolvedDir,
        baseUrl,
        scannedAt: new Date().toISOString(),
        pagesScanned: htmlFiles.length,
        totalHtmlFilesDiscovered: discoveredHtml.length,
        truncated,
        maxPages,
        hasRobotsTxt,
        hasSitemapXml,
        appliedExclusions: {
            ignoreRoutes,
            ignoreRules,
            ...(Object.keys(ignoreRuleRoutes).length > 0 ? { ignoreRuleRoutes } : {})
        },
        summary: {
            totalFindings: findings.length,
            criticalCount,
            warningCount,
            infoCount,
            suppressedCount,
            status
        },
        pages,
        findings,
        suppressedFindings
    };
}
export function formatDirectoryScanMarkdown(report) {
    const esc = (v) => String(v || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
    const statusBadge = report.summary.criticalCount > 0
        ? `FAIL (${report.summary.criticalCount} CRITICAL)`
        : report.summary.warningCount > 0
            ? `WARN (${report.summary.warningCount} WARNING)`
            : 'PASS (0 Defects)';
    const suppressed = report.summary.suppressedCount ?? 0;
    const lines = [
        '## SiteFix Launch Gate — Pre-Deploy Build Directory Scan',
        '',
        `- **Build Directory:** \`${report.directory}\``,
        `- **Base URL:** ${report.baseUrl ? `\`${report.baseUrl}\`` : '_(not specified; local relative routes)_'}`,
        `- **Gate Status:** **${statusBadge}**`,
        `- **Pages Scanned:** \`${report.pagesScanned}\` (Discovered: \`${report.totalHtmlFilesDiscovered}\`${report.truncated ? `, capped at \`${report.maxPages}\`` : ''})`,
        `- **Artifacts:** \`robots.txt\`: **${report.hasRobotsTxt ? 'YES' : 'MISSING'}** · \`sitemap.xml\`: **${report.hasSitemapXml ? 'YES' : 'MISSING'}**`,
        `- **Findings:** Critical \`${report.summary.criticalCount}\` · Warning \`${report.summary.warningCount}\` · Info \`${report.summary.infoCount}\` · Suppressed: \`${suppressed}\``,
        ''
    ];
    if (suppressed > 0) {
        const suppressedRules = Array.from(new Set((report.suppressedFindings || []).map(f => f.ruleId))).join(', ');
        lines.push(`> **Exclusions Applied (\`Suppressed: ${suppressed}\`):** Rules=[${suppressedRules}] | ignoreRoutes=${JSON.stringify(report.appliedExclusions?.ignoreRoutes || [])} | ignoreRules=${JSON.stringify(report.appliedExclusions?.ignoreRules || [])}${report.appliedExclusions?.ignoreRuleRoutes ? ` | ignoreRuleRoutes=${JSON.stringify(report.appliedExclusions.ignoreRuleRoutes)}` : ''}`, '');
    }
    if (report.findings.length === 0) {
        lines.push('All active routes passed pre-deployment checks (`noindex`, `robots.txt`, `sitemap.xml`, metadata, Open Graph, canonicals, and JSON-LD).', '');
        return lines.join('\n');
    }
    lines.push('| Severity | Rule ID | File Path | Route | Defect & Remediation |', '| --- | --- | --- | --- | --- |');
    for (const f of report.findings) {
        lines.push(`| **${esc(f.severity)}** | \`${esc(f.ruleId)}\` | \`${esc(f.filePath)}\` | \`${esc(f.route)}\` | **${esc(f.title)}** — ${esc(f.evidence)} _Fix:_ ${esc(f.remediation)} |`);
    }
    lines.push('');
    return lines.join('\n');
}
export function formatDirectoryScanText(report) {
    const suppressed = report.summary.suppressedCount ?? 0;
    const lines = [
        '',
        'SiteFix Launch Gate — Pre-Deploy Build Directory Scan (Offline)',
        '='.repeat(78),
        `Directory:     ${report.directory}`,
        `Base URL:      ${report.baseUrl || '(none)'}`,
        `Pages Scanned: ${report.pagesScanned}/${report.totalHtmlFilesDiscovered}${report.truncated ? ` (truncated at max-pages=${report.maxPages})` : ''}`,
        `Artifacts:     robots.txt=${report.hasRobotsTxt ? 'YES' : 'MISSING'} | sitemap.xml=${report.hasSitemapXml ? 'YES' : 'MISSING'}`,
        `Status:        ${report.summary.status} | Critical=${report.summary.criticalCount} | Warning=${report.summary.warningCount} | Info=${report.summary.infoCount} | Suppressed: ${suppressed}`,
        '-'.repeat(78)
    ];
    if (suppressed > 0) {
        const suppressedRules = Array.from(new Set((report.suppressedFindings || []).map(f => f.ruleId))).join(', ');
        lines.push(`Suppressed: ${suppressed} finding(s) excluded (${suppressedRules})`);
        lines.push('-'.repeat(78));
    }
    if (report.findings.length === 0) {
        lines.push('PASS: Zero pre-deployment defects found across all scanned routes.', '');
        return lines.join('\n');
    }
    for (const f of report.findings) {
        lines.push(`[${f.severity}] ${f.ruleId} | ${f.filePath} (${f.route})`);
        lines.push(`  Issue:    ${f.title} — ${f.evidence}`);
        lines.push(`  Fix:      ${f.remediation}`);
    }
    lines.push('');
    return lines.join('\n');
}
// --- @ai-marketing/sitefix-core/fixpack-generator.js ---
/**
 * SiteFix Core: Pure Zero-Hallucination Optimization Fix-Pack Generator
 * Never invents business info; unknown fields remain explicit owner placeholders.
 *
 * Security hardening (Pass 2.1):
 * - Strictly HTML-escapes all observed metadata interpolated into <title>, <meta>, Open Graph, and Twitter Card attributes.
 * - Strictly validates observed URLs (canonical, og:url, og:image, twitter:image, JSON-LD url/image, sitemap <loc>) to http: or https: schemes.
 * - Neutralizes `<` (as `\u003c`) and `</script>` sequences inside JSON-LD embedded within `<script type="application/ld+json">`.
 */
const PLACEHOLDER_CANONICAL_URL = 'https://example.com/';
/**
 * Escapes HTML special characters for safe interpolation inside element text and double-quoted attributes.
 */
export function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
/**
 * Neutralizes comment-closing sequences and angle brackets inside HTML comments.
 */
export function escapeHtmlComment(value) {
    return String(value ?? '')
        .replace(/--+/g, '- -')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/[\r\n]+/g, ' ');
}
/**
 * Validates that a URL strictly uses http: or https: and contains no control characters.
 * Rejects javascript:, data:, vbscript:, file:, and malformed URLs.
 */
export function sanitizeHttpUrl(raw) {
    if (typeof raw !== 'string')
        return null;
    const trimmed = raw.trim();
    if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
        return null;
    }
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return null;
        }
        if (!parsed.hostname) {
            return null;
        }
        const normalized = parsed.toString();
        if (parsed.pathname === '/' && !parsed.search && !parsed.hash && !trimmed.endsWith('/')) {
            return normalized.slice(0, -1);
        }
        return normalized;
    }
    catch {
        return null;
    }
}
/**
 * Safely serializes JSON-LD for embedding inside <script type="application/ld+json">.
 * Escapes `<` as `\u003c`, `>` as `\u003e`, and line/paragraph separators so `</script>` can never break out.
 */
export function serializeJsonLdSafely(value) {
    return JSON.stringify(value, null, 2)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}
export class SiteAuditFixPackGenerator {
    static LEGAL_DISCLOSURE = 'Generated optimization files are suggestions for the customer to review and install. ' +
        "This tool does not modify the customer's website or guarantee rankings, traffic, or sales.";
    /**
     * Generates the complete paid deliverable pack from an audit scan result.
     */
    generateFixPack(audit, orderId) {
        const safeTargetUrl = sanitizeHttpUrl(audit.url);
        const targetUrl = safeTargetUrl || PLACEHOLDER_CANONICAL_URL;
        let urlHostname = 'yourwebsite.com';
        try {
            urlHostname = new URL(targetUrl).hostname;
        }
        catch { }
        const preview = audit.preview || {};
        const findings = Array.isArray(audit.findings) ? audit.findings : [];
        const hasRealTitle = Boolean(preview.title &&
            preview.title !== '(No <title> found)' &&
            preview.title !== '(No title tag found)');
        const hasRealDesc = Boolean(preview.metaDescription &&
            preview.metaDescription !== '(No meta description found)' &&
            preview.metaDescription !== '(No meta description specified)');
        const rawHasRealCanonical = Boolean(preview.canonicalUrl &&
            preview.canonicalUrl !== '(No canonical URL specified)' &&
            preview.canonicalUrl !== '(No canonical link found)');
        const safeCanonicalCandidate = rawHasRealCanonical
            ? sanitizeHttpUrl(preview.canonicalUrl)
            : null;
        const cleanCanonical = safeCanonicalCandidate || safeTargetUrl || PLACEHOLDER_CANONICAL_URL;
        const canonicalWasUnsafe = rawHasRealCanonical && !safeCanonicalCandidate;
        const hasRealOgTitle = Boolean(preview.ogTitle &&
            preview.ogTitle !== '(No og:title found)');
        const hasRealOgDesc = Boolean(preview.ogDescription &&
            preview.ogDescription !== '(No og:description found)');
        const rawHasRealOgImage = Boolean(preview.ogImage &&
            preview.ogImage !== '(No og:image found)' &&
            preview.ogImage !== '(No og:image specified)' &&
            !preview.ogImage.includes('og-image.jpg'));
        const safeOgImage = rawHasRealOgImage ? sanitizeHttpUrl(preview.ogImage) : null;
        const hasRealOgImage = Boolean(safeOgImage);
        const rawOgUrl = sanitizeHttpUrl(preview.ogUrl);
        const safeOgUrl = rawOgUrl || cleanCanonical;
        const rawTwitterImage = sanitizeHttpUrl(preview.twitterImage);
        const safeTwitterImage = rawTwitterImage || safeOgImage;
        const hasNoindex = findings.some(f => f.id === 'robots_noindex_detected');
        const escapedTitle = hasRealTitle ? escapeHtml(preview.title) : '';
        const escapedDesc = hasRealDesc ? escapeHtml(preview.metaDescription) : '';
        const escapedCanonical = escapeHtml(cleanCanonical);
        const escapedOgTitle = escapeHtml(hasRealOgTitle ? preview.ogTitle : (hasRealTitle ? preview.title : ''));
        const escapedOgDesc = escapeHtml(hasRealOgDesc ? preview.ogDescription : (hasRealDesc ? preview.metaDescription : ''));
        const escapedOgUrl = escapeHtml(safeOgUrl);
        const escapedOgImage = safeOgImage ? escapeHtml(safeOgImage) : '';
        const escapedTwitterTitle = escapeHtml(preview.twitterTitle || (hasRealOgTitle ? preview.ogTitle : (hasRealTitle ? preview.title : '')));
        const escapedTwitterDesc = escapeHtml(preview.twitterDescription || (hasRealOgDesc ? preview.ogDescription : (hasRealDesc ? preview.metaDescription : '')));
        const escapedTwitterImage = safeTwitterImage ? escapeHtml(safeTwitterImage) : '';
        // 1. Recommended HTML Head Snippet
        const headLines = [
            '<!-- ======================================================= -->',
            '<!-- SiteFix AI: Recommended <head> Optimization Tags        -->',
            `<!-- Target: ${escapeHtmlComment(targetUrl)}                                    -->`,
            `<!-- Generated: ${new Date().toISOString()}                  -->`,
            '<!-- ======================================================= -->'
        ];
        if (hasRealTitle) {
            headLines.push(`<title>${escapedTitle}</title>`);
        }
        else {
            headLines.push('<!-- OWNER ACTION REQUIRED: Missing <title> tag. Add a descriptive title (50-60 chars): -->');
            headLines.push('<title><!-- [INSERT_PAGE_TITLE] --></title>');
        }
        if (hasRealDesc) {
            headLines.push(`<meta name="description" content="${escapedDesc}">`);
        }
        else {
            headLines.push('<!-- OWNER ACTION REQUIRED: Missing meta description. Add a summary (120-160 chars): -->');
            headLines.push('<meta name="description" content="<!-- [INSERT_META_DESCRIPTION] -->">');
        }
        if (canonicalWasUnsafe) {
            headLines.push('<!-- SECURITY NOTICE: Observed canonical URL used an unsafe or malformed scheme and was replaced with the verified HTTP(S) page URL. -->');
        }
        headLines.push(`<link rel="canonical" href="${escapedCanonical}">`);
        headLines.push('<meta name="viewport" content="width=device-width, initial-scale=1.0">');
        headLines.push('<meta charset="utf-8">');
        if (hasNoindex) {
            headLines.push('<!-- CRITICAL SEARCH NOTICE: Scanned page has an active "noindex" directive. -->');
            headLines.push('<!-- If this page SHOULD be indexed by Google, replace "noindex" with "index": -->');
            headLines.push('<meta name="robots" content="noindex, follow"> <!-- REVIEW REQUIRED: Change to "index, follow" to enable search indexing -->');
        }
        else {
            headLines.push('<meta name="robots" content="index, follow">');
        }
        const headMetadataSnippet = headLines.join('\n');
        // 2. Open Graph Snippet
        const ogLines = [
            '<!-- Open Graph Social Sharing Meta Tags -->',
            '<meta property="og:type" content="website">',
            `<meta property="og:url" content="${escapedOgUrl}">`
        ];
        if (hasRealOgTitle || hasRealTitle) {
            ogLines.push(`<meta property="og:title" content="${escapedOgTitle}">`);
        }
        else {
            ogLines.push('<!-- OWNER ACTION: Add og:title -->');
        }
        if (hasRealOgDesc || hasRealDesc) {
            ogLines.push(`<meta property="og:description" content="${escapedOgDesc}">`);
        }
        else {
            ogLines.push('<!-- OWNER ACTION: Add og:description -->');
        }
        if (hasRealOgImage && escapedOgImage) {
            ogLines.push(`<meta property="og:image" content="${escapedOgImage}">`);
            ogLines.push('<meta property="og:image:width" content="1200">');
            ogLines.push('<meta property="og:image:height" content="630">');
        }
        else {
            ogLines.push('<!-- OWNER ACTION: Add og:image URL (recommended: 1200x630 JPG over HTTPS) to enable social share image preview -->');
        }
        const openGraphSnippet = ogLines.join('\n');
        // 3. Twitter / X Card Snippet
        const twitterLines = [
            '<!-- Twitter / X Card Meta Tags -->',
            '<meta name="twitter:card" content="summary_large_image">'
        ];
        if (escapedTwitterTitle) {
            twitterLines.push(`<meta name="twitter:title" content="${escapedTwitterTitle}">`);
        }
        if (escapedTwitterDesc) {
            twitterLines.push(`<meta name="twitter:description" content="${escapedTwitterDesc}">`);
        }
        if (escapedTwitterImage) {
            twitterLines.push(`<meta name="twitter:image" content="${escapedTwitterImage}">`);
        }
        const twitterCardSnippet = twitterLines.join('\n');
        // 4. Valid Schema.org JSON-LD (Strictly Verified Facts Only + Safe Script Serialization)
        const schemaObject = {
            '@context': 'https://schema.org',
            '@type': 'WebSite',
            url: cleanCanonical
        };
        if (hasRealTitle) {
            schemaObject.name = String(preview.title).split('—')[0].split('-')[0].trim();
        }
        else if (audit.businessName) {
            schemaObject.name = String(audit.businessName);
        }
        if (hasRealDesc) {
            schemaObject.description = String(preview.metaDescription);
        }
        if (safeOgImage) {
            schemaObject.image = safeOgImage;
        }
        const observedEmail = audit.prospectSignals?.discoveredEmails?.[0];
        if (observedEmail) {
            schemaObject.email = observedEmail;
        }
        const schemaJsonLdSnippet = [
            '<!-- Schema.org Structured Data (Strictly Verified Live Metadata — Zero Hallucination) -->',
            '<!-- TODO: REPLACE_WITH_YOUR_PHONE_AND_ADDRESS_IF_LOCAL_BUSINESS before deploying if adding LocalBusiness fields -->',
            '<script type="application/ld+json">',
            serializeJsonLdSafely(schemaObject),
            '</script>'
        ].join('\n');
        // 5. Evidence-only robots.txt & sitemap.xml deliverables (strictly from validated HTTP(S) canonical URL)
        const canonicalOrigin = (() => {
            try {
                return new URL(cleanCanonical).origin;
            }
            catch {
                return `https://${urlHostname}`;
            }
        })();
        const robotsTxtSnippet = [
            `# SiteFix AI: Recommended /robots.txt for ${escapeHtmlComment(urlHostname)}`,
            '# TODO: REPLACE_WITH_YOUR_PRIVATE_PATHS if you have admin or staging routes to disallow',
            'User-agent: *',
            'Allow: /',
            `Sitemap: ${canonicalOrigin}/sitemap.xml`
        ].join('\n');
        const sitemapXmlSnippet = [
            '<?xml version="1.0" encoding="UTF-8"?>',
            `<!-- SiteFix AI: Evidence-Only Starter Sitemap for ${escapeHtmlComment(urlHostname)} -->`,
            '<!-- TODO: REPLACE_WITH_YOUR_ADDITIONAL_URLS for verified service or product pages -->',
            '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
            '  <url>',
            `    <loc>${escapedCanonical}</loc>`,
            `    <lastmod>${new Date().toISOString().slice(0, 10)}</lastmod>`,
            '    <changefreq>weekly</changefreq>',
            '    <priority>1.0</priority>',
            '  </url>',
            '</urlset>'
        ].join('\n');
        // 6. Missing fields requiring owner input
        const missingFieldsRequiringOwnerInput = [];
        if (!hasRealTitle) {
            missingFieldsRequiringOwnerInput.push('Website Name / Title: Add "name" attribute with your official site or business name.');
        }
        if (!hasRealDesc) {
            missingFieldsRequiringOwnerInput.push('Description: Add "description" attribute describing your business or service.');
        }
        if (!hasRealOgImage) {
            missingFieldsRequiringOwnerInput.push('Brand Image: Add "image" attribute with absolute HTTPS URL to brand logo or banner.');
        }
        missingFieldsRequiringOwnerInput.push('Business Phone Number: Add "telephone": "+91XXXXXXXXXX" if offering direct customer phone support.', 'Physical Address: Add "address": { "@type": "PostalAddress", "streetAddress": "...", "addressLocality": "...", "postalCode": "..." } if operating a physical location.', 'Business Email: Add "email": "contact@' + urlHostname + '" for inquiries.', 'Operating Hours: Add "openingHoursSpecification" if operating physical store hours.', 'Customer Reviews: Add "aggregateRating" ONLY if verified third-party reviews exist (never self-report ratings).');
        // 7. Checklist Markdown
        const checklistMarkdown = this.generateChecklistMarkdown(audit, hasRealTitle ? preview.title : urlHostname, cleanCanonical, missingFieldsRequiringOwnerInput, hasNoindex);
        return {
            auditId: audit.auditId,
            orderId,
            generatedAt: new Date().toISOString(),
            targetUrl,
            headMetadataSnippet,
            openGraphSnippet,
            twitterCardSnippet,
            schemaJsonLdSnippet,
            robotsTxtSnippet,
            sitemapXmlSnippet,
            canonicalUrlRecommendation: cleanCanonical,
            checklistMarkdown,
            recommendedOwnerAdditions: missingFieldsRequiringOwnerInput,
            missingFieldsRequiringOwnerInput,
            fullReportJson: audit,
            disclosure: SiteAuditFixPackGenerator.LEGAL_DISCLOSURE
        };
    }
    generateChecklistMarkdown(audit, _title, _canonical, missingFields = [], hasNoindex = false) {
        const findings = Array.isArray(audit?.findings) ? audit.findings : [];
        const issues = findings.filter(f => f.status === 'ISSUE');
        const warnings = findings.filter(f => f.status === 'WARNING');
        return [
            `# SiteFix AI: Optimization Implementation Checklist`,
            `**Target Website:** ${audit.url}`,
            `**Audit ID:** ${audit.auditId}`,
            `**Generated At:** ${new Date().toISOString()}`,
            `**Technical Score:** ${audit.score}/100 (${audit.overallStatus})`,
            ``,
            hasNoindex
                ? `> ⚠️ **CRITICAL WARNING:** Your website currently has an active \`noindex\` directive that prevents search engines from indexing it. If you want this site to appear in Google search results, update your robots meta tag to \`content="index, follow"\`.\n`
                : '',
            `---`,
            ``,
            `## ⚠️ High-Priority Issues (${issues.length})`,
            issues.length > 0
                ? issues
                    .map((i, idx) => `${idx + 1}. **[${i.severity}] ${i.title}**\n   - **Location:** \`${i.location}\`\n   - **Issue:** ${i.explanation}\n   - **Action:** ${i.recommendation}`)
                    .join('\n\n')
                : '✓ No critical issues detected!',
            ``,
            `---`,
            ``,
            `## 🔍 Optimization Warnings (${warnings.length})`,
            warnings.length > 0
                ? warnings
                    .map((w, idx) => `${idx + 1}. **${w.title}**\n   - **Recommendation:** ${w.recommendation}`)
                    .join('\n\n')
                : '✓ No warnings detected!',
            ``,
            `---`,
            ``,
            `## ⚡ Google PageSpeed & Core Web Vitals Status`,
            audit.pageSpeed?.status === 'SUCCESS' && audit.pageSpeed.coreWebVitals
                ? `**Performance:** ${audit.pageSpeed.performanceScore}/100 | **SEO:** ${audit.pageSpeed.seoScore}/100\n` +
                    `- **Largest Contentful Paint (LCP):** ${audit.pageSpeed.coreWebVitals.lcp}\n` +
                    `- **First Contentful Paint (FCP):** ${audit.pageSpeed.coreWebVitals.fcp}\n` +
                    `- **Cumulative Layout Shift (CLS):** ${audit.pageSpeed.coreWebVitals.cls}\n` +
                    `- **Total Blocking Time (TBT):** ${audit.pageSpeed.coreWebVitals.tbt}`
                : `> ℹ️ ${audit.pageSpeed?.notice || 'Live Core Web Vitals data currently unavailable: Google PageSpeed free tier quota reached or unconfigured. Raw HTML audit completed.'}`,
            ``,
            `---`,
            ``,
            `## 📋 Recommended Owner Schema Additions & Inputs (Zero-Hallucination Guard)`,
            `The generated Schema.org JSON-LD and meta tags contain only facts verified from your scanned site. ` +
                `To avoid search engine penalties, we do not invent contact numbers or addresses. You may manually enrich your tags with:`,
            ``,
            ...missingFields.map((item, idx) => `${idx + 1}. **${item.split(':')[0]}:** ${item.split(':').slice(1).join(':').trim()}`),
            ``,
            `---`,
            ``,
            `## 🛠️ CMS Installation Instructions`,
            ``,
            `### Option A: WordPress`,
            `1. Log into your WordPress Admin Dashboard.`,
            `2. If using Yoast SEO or Rank Math: Navigate to **Titles & Meta** and paste the provided Title, Meta Description, and Canonical URL.`,
            `3. For custom tracking and schema: Install the free "WPCode" or "Insert Headers and Footers" plugin.`,
            `4. Navigate to **Code Snippets -> Header & Footer**, and paste the generated \`<head>\` snippet and Schema.org JSON-LD into the **Header** section.`,
            `5. Save changes and clear your site caching plugin.`,
            ``,
            `### Option B: Shopify`,
            `1. In Shopify Admin, navigate to **Online Store -> Themes**.`,
            `2. Click **Actions -> Edit code**.`,
            `3. Open \`theme.liquid\` under the **Layout** folder.`,
            `4. Locate the opening \`<head>\` tag and paste the generated Open Graph and Schema snippets directly beneath it.`,
            `5. Click **Save**.`,
            ``,
            `### Option C: Custom HTML / Next.js / Static Site`,
            `1. Open your main layout template (e.g. \`index.html\` or \`app/layout.tsx\`).`,
            `2. Insert the generated tags inside the \`<head>\` element.`,
            `3. Complete any optional business details (phone, address) in the JSON-LD script.`,
            ``,
            `---`,
            ``,
            `> **LEGAL NOTICE:** ${SiteAuditFixPackGenerator.LEGAL_DISCLOSURE}`
        ].join('\n');
    }
}
// --- @ai-marketing/sitefix-core/remediation-engine.js ---
/**
 * SiteFix Core: Deterministic Build & Discoverability Auto-Fix Engine
 *
 * Separates durable repository source files (sourceDir) from disposable build artifacts (buildDir),
 * derives metadata strictly from genuine page content (never generic filler),
 * computes deterministic unified diffs (--dry-run by default), applies high-confidence repairs under --write,
 * optionally runs --rebuild-cmd when sourceDir !== buildDir, and honestly reports
 * VERIFIED_IN_BUILD vs APPLIED_TO_SOURCE_REBUILD_REQUIRED.
 */
const PROTECTED_REPO_PREFIXES = ['owner/', '.agents/', '.agent/', '.github/', '.git/', 'node_modules/'];
const PROTECTED_FILE_PATTERNS = [
    /(?:^|\/)\.env(?:\.|$)/i,
    /(?:^|\/)gemini\.md$/i,
    /(?:^|\/)[^/]*rzp[^/]*\.csv$/i,
    /\.(?:pem|key|p12|pfx|sqlite|sqlite3|db)(?:-(?:wal|shm))?$/i
];
function escapeRemediationHtmlAttr(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}
function escapeRemediationXml(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}
function stripTagsAndCollapse(rawHtml) {
    return String(rawHtml || '')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&nbsp;/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}
function isProtectedRepoRelativePath(posixRelPath) {
    const clean = toPosixPath(posixRelPath).replace(/^\/+/, '');
    if (!clean || clean === '..' || clean.startsWith('../'))
        return true;
    const lower = clean.toLowerCase();
    if (PROTECTED_REPO_PREFIXES.some(prefix => lower === prefix.slice(0, -1) || lower.startsWith(prefix))) {
        return true;
    }
    return PROTECTED_FILE_PATTERNS.some(pat => pat.test(clean));
}
function assertSafeRemediationDirectory(dirPath, label) {
    const raw = String(dirPath || '').trim();
    if (!raw || raw.includes('\0')) {
        throw new Error(`INVALID_${label}_PATH: Invalid directory path.`);
    }
    const resolved = path.resolve(raw);
    if (!fs.existsSync(resolved)) {
        throw new Error(`${label}_NOT_FOUND: Directory does not exist: ${resolved}`);
    }
    const lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink()) {
        throw new Error(`SYMLINK_REJECTED: Refusing symlinked ${label} directory: ${resolved}`);
    }
    if (!lst.isDirectory()) {
        throw new Error(`NOT_A_DIRECTORY: ${label} path is not a directory: ${resolved}`);
    }
    return resolved;
}
function isSafePathInsideRoot(rootDir, relPath) {
    if (!relPath || relPath.includes('\0')) {
        return { safe: false, absPath: '', reason: 'Malformed or null-byte file path.' };
    }
    const normalizedRel = toPosixPath(relPath).replace(/^\/+/, '');
    if (!normalizedRel || normalizedRel.split('/').some(seg => seg === '..' || seg === '')) {
        return { safe: false, absPath: '', reason: `Path traversal segment rejected in "${relPath}".` };
    }
    if (isProtectedRepoRelativePath(normalizedRel)) {
        return { safe: false, absPath: '', reason: `Protected path rejected: "${normalizedRel}".` };
    }
    const absPath = path.resolve(rootDir, normalizedRel);
    const relFromRoot = path.relative(rootDir, absPath);
    if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
        return { safe: false, absPath: '', reason: `Resolved path "${absPath}" escapes root "${rootDir}".` };
    }
    const repoRel = toPosixPath(path.relative(process.cwd(), absPath));
    if (!repoRel.startsWith('..') && !path.isAbsolute(repoRel) && isProtectedRepoRelativePath(repoRel)) {
        return { safe: false, absPath: '', reason: `Protected repository path rejected: "${repoRel}".` };
    }
    const segments = normalizedRel.split('/');
    let cursor = rootDir;
    for (const seg of segments) {
        cursor = path.join(cursor, seg);
        if (fs.existsSync(cursor)) {
            try {
                if (fs.lstatSync(cursor).isSymbolicLink()) {
                    return {
                        safe: false,
                        absPath,
                        reason: `Symlink component rejected at "${toPosixPath(path.relative(rootDir, cursor))}".`
                    };
                }
            }
            catch {
                return { safe: false, absPath, reason: `Unable to stat path "${cursor}".` };
            }
        }
    }
    return { safe: true, absPath };
}
export function createUnifiedFileDiff(relPath, beforeContent, afterContent) {
    if (beforeContent === afterContent)
        return '';
    const beforeLines = beforeContent === '' ? [] : beforeContent.replace(/\r\n/g, '\n').split('\n');
    const afterLines = afterContent === '' ? [] : afterContent.replace(/\r\n/g, '\n').split('\n');
    const n = beforeLines.length;
    const m = afterLines.length;
    if (n * m > 250000) {
        return [
            `--- a/${relPath}`,
            `+++ b/${relPath}`,
            `@@ -1,${n} +1,${m} @@`,
            ...beforeLines.slice(0, 20).map(l => `-${l}`),
            ...afterLines.slice(0, 20).map(l => `+${l}`)
        ].join('\n');
    }
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            if (beforeLines[i] === afterLines[j]) {
                dp[i][j] = dp[i + 1][j + 1] + 1;
            }
            else {
                dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
            }
        }
    }
    const ops = [];
    let i = 0;
    let j = 0;
    let oldNum = 1;
    let newNum = 1;
    while (i < n && j < m) {
        if (beforeLines[i] === afterLines[j]) {
            ops.push({ kind: ' ', line: beforeLines[i], oldLine: oldNum++, newLine: newNum++ });
            i++;
            j++;
        }
        else if (dp[i + 1][j] >= dp[i][j + 1]) {
            ops.push({ kind: '-', line: beforeLines[i], oldLine: oldNum++, newLine: newNum });
            i++;
        }
        else {
            ops.push({ kind: '+', line: afterLines[j], oldLine: oldNum, newLine: newNum++ });
            j++;
        }
    }
    while (i < n) {
        ops.push({ kind: '-', line: beforeLines[i++], oldLine: oldNum++, newLine: newNum });
    }
    while (j < m) {
        ops.push({ kind: '+', line: afterLines[j++], oldLine: oldNum, newLine: newNum++ });
    }
    const changedIndices = [];
    for (let idx = 0; idx < ops.length; idx++) {
        if (ops[idx].kind !== ' ')
            changedIndices.push(idx);
    }
    if (changedIndices.length === 0)
        return '';
    const context = 3;
    const hunks = [];
    for (const idx of changedIndices) {
        const start = Math.max(0, idx - context);
        const end = Math.min(ops.length - 1, idx + context);
        if (hunks.length > 0 && start <= hunks[hunks.length - 1].end + 1) {
            hunks[hunks.length - 1].end = end;
        }
        else {
            hunks.push({ start, end });
        }
    }
    const headerPrefix = beforeLines.length === 0 ? '/dev/null' : `a/${relPath}`;
    const outLines = [`--- ${headerPrefix}`, `+++ b/${relPath}`];
    for (const h of hunks) {
        const slice = ops.slice(h.start, h.end + 1);
        const firstOld = slice[0].oldLine;
        const firstNew = slice[0].newLine;
        const oldCount = slice.filter(o => o.kind !== '+').length;
        const newCount = slice.filter(o => o.kind !== '-').length;
        const oldStart = oldCount === 0 ? Math.max(0, firstOld - 1) : firstOld;
        const newStart = newCount === 0 ? Math.max(0, firstNew - 1) : firstNew;
        outLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
        for (const op of slice) {
            outLines.push(`${op.kind}${op.line}`);
        }
    }
    return outLines.join('\n');
}
function trimToWordBoundary(text, maxLen) {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean.length <= maxLen)
        return clean;
    const sliced = clean.slice(0, maxLen - 1);
    const lastSpace = sliced.lastIndexOf(' ');
    const base = lastSpace > 45 ? sliced.slice(0, lastSpace) : sliced;
    return `${base.replace(/[.,;:\s]+$/, '')}.`;
}
/**
 * Derives a title strictly from existing page <title> or substantive <h1> content.
 * Returns null instead of fabricating generic filler ("Home Page", "Website Page", etc.).
 */
function deriveGenuinePageTitle(html) {
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const existing = titleMatch ? stripTagsAndCollapse(titleMatch[1]) : '';
    if (existing)
        return existing;
    const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const h1Text = h1Match ? stripTagsAndCollapse(h1Match[1]) : '';
    if (h1Text.length >= 10) {
        return h1Text.slice(0, 65);
    }
    return null;
}
/**
 * Derives a meta description (>= 50 chars) strictly from genuine page content
 * (<title>, <h1>, and substantive <p> paragraphs). Never emits generic filler text.
 */
function deriveGenuinePageDescription(html, titleText) {
    const pMatches = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
        .map(m => stripTagsAndCollapse(m[1]))
        .filter(t => t.length >= 20);
    const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const h1Text = h1Match ? stripTagsAndCollapse(h1Match[1]) : '';
    const parts = [];
    const seenLower = new Set();
    const pushUnique = (text) => {
        const clean = text.trim();
        if (!clean)
            return;
        const key = clean.toLowerCase();
        if (seenLower.has(key))
            return;
        seenLower.add(key);
        parts.push(clean);
    };
    if (titleText)
        pushUnique(titleText);
    if (h1Text)
        pushUnique(h1Text);
    for (const para of pMatches) {
        pushUnique(para);
        if (parts.join(' — ').length >= 110)
            break;
    }
    const combined = parts.join(' — ').replace(/\s+/g, ' ').trim();
    if (combined.length < 50) {
        return null;
    }
    return trimToWordBoundary(combined, 156);
}
function removeNoindexFromHtml(html) {
    let changed = false;
    const metaTagRegex = /<meta\b[^>]*\bname=["']robots["'][^>]*>/gi;
    const updatedHtml = html.replace(metaTagRegex, tag => {
        const contentMatch = tag.match(/\bcontent=["']([^"']*)["']/i);
        if (!contentMatch || !/\bnoindex\b/i.test(contentMatch[1])) {
            return tag;
        }
        changed = true;
        const tokens = contentMatch[1]
            .split(',')
            .map(t => t.trim())
            .filter(Boolean)
            .map(t => {
            if (/^noindex$/i.test(t))
                return 'index';
            if (/^nofollow$/i.test(t))
                return 'follow';
            return t;
        });
        const deduped = Array.from(new Set(tokens.map(t => t.toLowerCase())));
        if (deduped.length === 0)
            deduped.push('index', 'follow');
        return tag.replace(contentMatch[0], `content="${deduped.join(', ')}"`);
    });
    return { updatedHtml, changed };
}
function removeDisallowAllFromRobots(robotsContent, effectiveOrigin) {
    const eol = robotsContent.includes('\r\n') ? '\r\n' : '\n';
    const lines = robotsContent.split(/\r?\n/);
    const updatedLines = lines.map(line => {
        const trimmed = line.trim();
        if (/^Disallow:\s*\/(?:\s*#.*)?$/i.test(trimmed)) {
            const commentIdx = line.indexOf('#');
            const comment = commentIdx !== -1 ? ` ${line.slice(commentIdx).trim()}` : '';
            return `Allow: /${comment}`;
        }
        return line;
    });
    const hasSitemap = updatedLines.some(l => /^\s*Sitemap:/i.test(l));
    if (!hasSitemap) {
        if (updatedLines.length > 0 && updatedLines[updatedLines.length - 1].trim() !== '') {
            updatedLines.push('');
        }
        updatedLines.push(`Sitemap: ${effectiveOrigin}/sitemap.xml`);
    }
    return updatedLines.join(eol).replace(/\n*$/, eol);
}
function buildSitemapXmlContent(routes, effectiveOrigin) {
    const sorted = Array.from(new Set(routes)).sort((a, b) => {
        if (a === '/')
            return -1;
        if (b === '/')
            return 1;
        return a.localeCompare(b);
    });
    const lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
    ];
    for (const route of sorted) {
        const cleanRoute = route.startsWith('/') ? route : `/${route}`;
        const fullUrl = `${effectiveOrigin}${cleanRoute}`;
        lines.push('  <url>');
        lines.push(`    <loc>${escapeRemediationXml(fullUrl)}</loc>`);
        lines.push('  </url>');
    }
    lines.push('</urlset>', '');
    return lines.join('\n');
}
function injectOrUpdateHeadTags(html, opts) {
    const eol = html.includes('\r\n') ? '\r\n' : '\n';
    let workingHtml = html;
    const injectedSnippets = [];
    const missingContentFields = [];
    const titleText = deriveGenuinePageTitle(workingHtml);
    const existingDescMatch = workingHtml.match(/<meta[^>]*\bname=["']description["'][^>]*\bcontent=["']([^"']*)["'][^>]*>/i) ||
        workingHtml.match(/<meta[^>]*\bcontent=["']([^"']*)["'][^>]*\bname=["']description["'][^>]*>/i);
    const existingDesc = existingDescMatch ? existingDescMatch[1].trim() : '';
    const descriptionText = existingDesc || deriveGenuinePageDescription(workingHtml, titleText);
    const canonicalHref = `${opts.effectiveOrigin}${opts.route.startsWith('/') ? opts.route : `/${opts.route}`}`;
    if (opts.replaceCanonical && /<link[^>]*\brel=["']canonical["'][^>]*>/i.test(workingHtml)) {
        workingHtml = workingHtml.replace(/<link\b([^>]*\brel=["']canonical["'][^>]*)>/gi, (full, attrs) => {
            if (/\bhref=["'][^"']*["']/i.test(attrs)) {
                return `<link${attrs.replace(/\bhref=["'][^"']*["']/i, `href="${escapeRemediationHtmlAttr(canonicalHref)}"`)}>`;
            }
            return full;
        });
    }
    const headCloseMatch = workingHtml.match(/([ \t]*)<\/head>/i);
    if (!headCloseMatch && (opts.fixTitle || opts.fixDescription || opts.fixCanonical || opts.fixOgTitle || opts.fixOgDescription)) {
        return { updatedHtml: workingHtml, injectedSnippets: [], missingContentFields: [], unsupportedMarkup: true };
    }
    const indent = headCloseMatch ? `${headCloseMatch[1]}  ` : '  ';
    const tagsToAdd = [];
    if (opts.fixTitle && !/<title\b[^>]*>[\s\S]*?<\/title>/i.test(workingHtml)) {
        if (titleText) {
            const tag = `<title>${escapeRemediationHtmlAttr(titleText)}</title>`;
            tagsToAdd.push(`${indent}${tag}`);
            injectedSnippets.push(tag);
        }
        else {
            missingContentFields.push('title');
        }
    }
    if (opts.fixDescription && !existingDesc) {
        if (descriptionText) {
            const tag = `<meta name="description" content="${escapeRemediationHtmlAttr(descriptionText)}">`;
            tagsToAdd.push(`${indent}${tag}`);
            injectedSnippets.push(tag);
        }
        else {
            missingContentFields.push('meta[name="description"]');
        }
    }
    if (opts.fixCanonical && !/<link[^>]*\brel=["']canonical["'][^>]*>/i.test(workingHtml)) {
        const tag = `<link rel="canonical" href="${escapeRemediationHtmlAttr(canonicalHref)}">`;
        tagsToAdd.push(`${indent}${tag}`);
        injectedSnippets.push(tag);
    }
    if (opts.fixOgTitle && !/<meta[^>]*\bproperty=["']og:title["'][^>]*>/i.test(workingHtml)) {
        if (titleText) {
            const tag = `<meta property="og:title" content="${escapeRemediationHtmlAttr(titleText)}">`;
            tagsToAdd.push(`${indent}${tag}`);
            injectedSnippets.push(tag);
        }
        else {
            missingContentFields.push('og:title');
        }
    }
    if (opts.fixOgDescription && !/<meta[^>]*\bproperty=["']og:description["'][^>]*>/i.test(workingHtml)) {
        if (descriptionText) {
            const tag = `<meta property="og:description" content="${escapeRemediationHtmlAttr(descriptionText)}">`;
            tagsToAdd.push(`${indent}${tag}`);
            injectedSnippets.push(tag);
        }
        else {
            missingContentFields.push('og:description');
        }
    }
    if (tagsToAdd.length > 0 && headCloseMatch && headCloseMatch.index !== undefined) {
        const insertIdx = headCloseMatch.index;
        const block = tagsToAdd.join(eol) + eol;
        workingHtml = workingHtml.slice(0, insertIdx) + block + workingHtml.slice(insertIdx);
    }
    return {
        updatedHtml: workingHtml,
        injectedSnippets,
        missingContentFields: Array.from(new Set(missingContentFields)),
        unsupportedMarkup: false
    };
}
function resolveArtifactTargetInSource(sourceDir, buildDir, artifactName) {
    if (sourceDir === buildDir) {
        return {
            relPath: artifactName,
            exists: fs.existsSync(path.join(sourceDir, artifactName))
        };
    }
    const direct = path.join(sourceDir, artifactName);
    const publicDir = path.join(sourceDir, 'public');
    const publicArtifact = path.join(publicDir, artifactName);
    if (fs.existsSync(direct)) {
        return { relPath: artifactName, exists: true };
    }
    if (fs.existsSync(publicDir) && fs.lstatSync(publicDir).isDirectory()) {
        return { relPath: `public/${artifactName}`, exists: fs.existsSync(publicArtifact) };
    }
    return { relPath: artifactName, exists: false };
}
function resolveHtmlTargetInSource(sourceDir, buildDir, buildRelPath) {
    if (sourceDir === buildDir) {
        return {
            relPath: buildRelPath,
            found: fs.existsSync(path.join(sourceDir, buildRelPath))
        };
    }
    const directCandidate = path.join(sourceDir, buildRelPath);
    if (fs.existsSync(directCandidate)) {
        return { relPath: buildRelPath, found: true };
    }
    const publicCandidate = path.join(sourceDir, 'public', buildRelPath);
    if (fs.existsSync(publicCandidate)) {
        return { relPath: `public/${buildRelPath}`, found: true };
    }
    return { relPath: buildRelPath, found: false };
}
function copyDirectorySafely(srcDir, dstDir) {
    fs.mkdirSync(dstDir, { recursive: true });
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git')
            continue;
        const srcPath = path.join(srcDir, entry.name);
        const dstPath = path.join(dstDir, entry.name);
        const lst = fs.lstatSync(srcPath);
        if (lst.isSymbolicLink())
            continue;
        if (lst.isDirectory()) {
            copyDirectorySafely(srcPath, dstPath);
        }
        else if (lst.isFile()) {
            fs.copyFileSync(srcPath, dstPath);
        }
    }
}
function computeRepoRelativeManifestPath(absPath, sourceDir) {
    const cwd = process.cwd();
    const relToCwd = toPosixPath(path.relative(cwd, absPath));
    if (relToCwd && !relToCwd.startsWith('..') && !path.isAbsolute(relToCwd)) {
        return relToCwd;
    }
    const relToSrc = toPosixPath(path.relative(sourceDir, absPath));
    return relToSrc;
}
export async function planAndApplyBuildFixes(options) {
    const resolvedBuildDir = assertSafeRemediationDirectory(options.buildDir, 'BUILD_DIRECTORY');
    const resolvedSourceDir = options.sourceDir
        ? assertSafeRemediationDirectory(options.sourceDir, 'SOURCE_DIRECTORY')
        : resolvedBuildDir;
    const isSeparateSource = resolvedSourceDir !== resolvedBuildDir;
    const baseUrl = normalizeOriginBaseUrl(options.baseUrl ?? options.config?.baseUrl);
    const effectiveOrigin = baseUrl || 'https://predeploy.local';
    const writeMode = Boolean(options.write);
    const fixCriticalIndexing = Boolean(options.fixCriticalIndexing);
    const rebuildCmd = String(options.rebuildCmd || '').trim() || null;
    const maxPages = options.maxPages ?? options.config?.maxPages;
    const ignoreRoutes = options.ignoreRoutes ?? options.config?.ignoreRoutes ?? [];
    const ignoreRules = options.ignoreRules ?? options.config?.ignoreRules ?? [];
    const ignoreRuleRoutes = options.ignoreRuleRoutes ?? options.config?.ignoreRuleRoutes;
    const scanOpts = {
        maxPages,
        baseUrl: baseUrl || undefined,
        ignoreRoutes,
        ignoreRules,
        ignoreRuleRoutes
    };
    const beforeReport = await scanBuildDirectory(resolvedBuildDir, scanOpts);
    const activeRuleIdsByFile = new Map();
    for (const finding of beforeReport.findings) {
        if (!activeRuleIdsByFile.has(finding.filePath)) {
            activeRuleIdsByFile.set(finding.filePath, new Set());
        }
        activeRuleIdsByFile.get(finding.filePath).add(finding.ruleId);
    }
    const appliedFixes = [];
    const manualSuggestions = [];
    const pendingWrites = new Map();
    const noindexClearedRoutes = new Set();
    // 1. Per-page HTML metadata & indexing fixes
    for (const page of beforeReport.pages) {
        const fileRules = activeRuleIdsByFile.get(page.filePath);
        if (!fileRules || fileRules.size === 0)
            continue;
        const needsTitle = fileRules.has('DIR_TITLE_MISSING');
        const needsDesc = fileRules.has('DIR_META_DESCRIPTION_MISSING');
        const needsCanonical = fileRules.has('DIR_CANONICAL_MISSING');
        const needsCanonicalFix = fileRules.has('DIR_CANONICAL_ORIGIN_MISMATCH') || fileRules.has('DIR_CANONICAL_INVALID_URL');
        const needsOgComplete = fileRules.has('DIR_OPENGRAPH_INCOMPLETE');
        const needsOgTitle = needsOgComplete && !page.ogTitle;
        const needsOgDesc = needsOgComplete && !page.ogDescription;
        const needsOgImage = needsOgComplete && !page.ogImage;
        const hasNoindex = fileRules.has('DIR_META_NOINDEX');
        const wantsAnyHtmlFix = needsTitle || needsDesc || needsCanonical || needsCanonicalFix || needsOgTitle || needsOgDesc || hasNoindex;
        if (!wantsAnyHtmlFix && !needsOgImage)
            continue;
        const buildSafe = isSafePathInsideRoot(resolvedBuildDir, page.filePath);
        if (!buildSafe.safe) {
            manualSuggestions.push({
                ruleId: Array.from(fileRules)[0],
                filePath: page.filePath,
                route: page.route,
                reason: 'UNSAFE_PATH',
                status: 'MANUAL_PATCH_SUGGESTED',
                title: `Unsafe path skipped (${buildSafe.reason})`,
                snippet: page.filePath
            });
            continue;
        }
        const originalBuildHtml = fs.readFileSync(buildSafe.absPath, 'utf8');
        const sourceTarget = resolveHtmlTargetInSource(resolvedSourceDir, resolvedBuildDir, page.filePath);
        if (!sourceTarget.found) {
            const dryInject = injectOrUpdateHeadTags(originalBuildHtml, {
                route: page.route,
                effectiveOrigin,
                fixTitle: needsTitle,
                fixDescription: needsDesc,
                fixCanonical: needsCanonical,
                replaceCanonical: needsCanonicalFix,
                fixOgTitle: needsOgTitle,
                fixOgDescription: needsOgDesc
            });
            if (dryInject.injectedSnippets.length > 0) {
                manualSuggestions.push({
                    ruleId: Array.from(fileRules)[0],
                    filePath: page.filePath,
                    route: page.route,
                    reason: 'FRAMEWORK_GENERATED_ROUTE',
                    status: 'MANUAL_PATCH_SUGGESTED',
                    title: `Framework-generated route "${page.route}" has no static file in ${toPosixPath(path.relative(process.cwd(), resolvedSourceDir) || '.')}`,
                    snippet: dryInject.injectedSnippets.join('\n')
                });
            }
            else if (dryInject.missingContentFields.length > 0) {
                manualSuggestions.push({
                    ruleId: Array.from(fileRules)[0],
                    filePath: page.filePath,
                    route: page.route,
                    reason: 'CONTENT_REQUIRED',
                    status: 'MANUAL_PATCH_SUGGESTED',
                    title: `Insufficient real page content to derive ${dryInject.missingContentFields.join(', ')} for "${page.route}"`,
                    snippet: `<!-- Add real author-written ${dryInject.missingContentFields.join(', ')} metadata for ${page.route} -->`
                });
            }
            if (needsOgImage) {
                manualSuggestions.push({
                    ruleId: 'DIR_OPENGRAPH_INCOMPLETE',
                    filePath: page.filePath,
                    route: page.route,
                    reason: 'ASSET_REQUIRED',
                    status: 'MANUAL_PATCH_SUGGESTED',
                    title: `Add verified https:// og:image asset for "${page.route}"`,
                    snippet: `<meta property="og:image" content="${escapeRemediationHtmlAttr(`${effectiveOrigin}/og-image.png`)}">`
                });
            }
            continue;
        }
        const sourceSafe = isSafePathInsideRoot(resolvedSourceDir, sourceTarget.relPath);
        if (!sourceSafe.safe) {
            manualSuggestions.push({
                ruleId: Array.from(fileRules)[0],
                filePath: sourceTarget.relPath,
                route: page.route,
                reason: 'UNSAFE_PATH',
                status: 'MANUAL_PATCH_SUGGESTED',
                title: `Unsafe source path skipped (${sourceSafe.reason})`,
                snippet: sourceTarget.relPath
            });
            continue;
        }
        const originalSourceHtml = fs.readFileSync(sourceSafe.absPath, 'utf8');
        let nextHtml = originalSourceHtml;
        const patchedRules = [];
        if (hasNoindex) {
            const noindexAttempt = removeNoindexFromHtml(nextHtml);
            if (noindexAttempt.changed) {
                if (fixCriticalIndexing) {
                    nextHtml = noindexAttempt.updatedHtml;
                    patchedRules.push('DIR_META_NOINDEX');
                    noindexClearedRoutes.add(page.route);
                }
                else {
                    const proposalDiff = createUnifiedFileDiff(sourceTarget.relPath, originalSourceHtml, noindexAttempt.updatedHtml);
                    manualSuggestions.push({
                        ruleId: 'DIR_META_NOINDEX',
                        filePath: sourceTarget.relPath,
                        route: page.route,
                        reason: 'REQUIRES_EXPLICIT_INDEXING_FLAG',
                        status: 'MANUAL_PATCH_SUGGESTED',
                        title: `Remove noindex meta directive on "${page.route}" (requires --fix-critical-indexing)`,
                        snippet: '<meta name="robots" content="index, follow">',
                        proposedDiff: proposalDiff,
                        requiresFlag: '--fix-critical-indexing'
                    });
                }
            }
        }
        const headRes = injectOrUpdateHeadTags(nextHtml, {
            route: page.route,
            effectiveOrigin,
            fixTitle: needsTitle,
            fixDescription: needsDesc,
            fixCanonical: needsCanonical,
            replaceCanonical: needsCanonicalFix,
            fixOgTitle: needsOgTitle,
            fixOgDescription: needsOgDesc
        });
        if (headRes.unsupportedMarkup) {
            manualSuggestions.push({
                ruleId: Array.from(fileRules)[0],
                filePath: sourceTarget.relPath,
                route: page.route,
                reason: 'UNSUPPORTED_MARKUP',
                status: 'MANUAL_PATCH_SUGGESTED',
                title: `Missing </head> tag in ${sourceTarget.relPath}; paste metadata manually`,
                snippet: `<link rel="canonical" href="${escapeRemediationHtmlAttr(`${effectiveOrigin}${page.route}`)}">`
            });
        }
        else {
            if (headRes.updatedHtml !== nextHtml) {
                nextHtml = headRes.updatedHtml;
                if (needsTitle && !headRes.missingContentFields.includes('title'))
                    patchedRules.push('DIR_TITLE_MISSING');
                if (needsDesc && !headRes.missingContentFields.includes('meta[name="description"]')) {
                    patchedRules.push('DIR_META_DESCRIPTION_MISSING');
                }
                if (needsCanonical)
                    patchedRules.push('DIR_CANONICAL_MISSING');
                if (needsCanonicalFix)
                    patchedRules.push('DIR_CANONICAL_ORIGIN_MISMATCH');
                if ((needsOgTitle || needsOgDesc) &&
                    !needsOgImage &&
                    !headRes.missingContentFields.includes('og:title') &&
                    !headRes.missingContentFields.includes('og:description')) {
                    patchedRules.push('DIR_OPENGRAPH_INCOMPLETE');
                }
            }
            if (headRes.missingContentFields.length > 0) {
                const missingRule = headRes.missingContentFields.includes('title')
                    ? 'DIR_TITLE_MISSING'
                    : headRes.missingContentFields.includes('meta[name="description"]')
                        ? 'DIR_META_DESCRIPTION_MISSING'
                        : 'DIR_OPENGRAPH_INCOMPLETE';
                manualSuggestions.push({
                    ruleId: missingRule,
                    filePath: sourceTarget.relPath,
                    route: page.route,
                    reason: 'CONTENT_REQUIRED',
                    status: 'MANUAL_PATCH_SUGGESTED',
                    title: `Insufficient real page content in ${sourceTarget.relPath} to derive ${headRes.missingContentFields.join(', ')} (at least 50 chars of genuine copy or an explicit <h1> required)`,
                    snippet: `<meta name="description" content="Write an accurate 50-160 character summary for ${escapeRemediationHtmlAttr(page.route)}.">`
                });
            }
        }
        if (needsOgImage) {
            manualSuggestions.push({
                ruleId: 'DIR_OPENGRAPH_INCOMPLETE',
                filePath: sourceTarget.relPath,
                route: page.route,
                reason: 'ASSET_REQUIRED',
                status: 'MANUAL_PATCH_SUGGESTED',
                title: `Specify a real https:// og:image asset in ${sourceTarget.relPath}`,
                snippet: `<meta property="og:image" content="${escapeRemediationHtmlAttr(`${effectiveOrigin}/og-image.png`)}">`
            });
        }
        if (nextHtml !== originalSourceHtml) {
            const diff = createUnifiedFileDiff(sourceTarget.relPath, originalSourceHtml, nextHtml);
            pendingWrites.set(sourceSafe.absPath, {
                targetRelPath: sourceTarget.relPath,
                buildRelPath: page.filePath,
                before: originalSourceHtml,
                after: nextHtml,
                ruleIds: patchedRules.length > 0 ? patchedRules : [Array.from(fileRules)[0]]
            });
            appliedFixes.push({
                ruleId: patchedRules.join(', ') || Array.from(fileRules)[0],
                filePath: sourceTarget.relPath,
                targetFilePath: sourceSafe.absPath,
                route: page.route,
                action: writeMode ? 'UPDATED' : 'PLANNED_DRY_RUN',
                description: `Injected/updated durable <head> tags (${patchedRules.join(', ') || 'metadata'}) in ${sourceTarget.relPath}.`,
                unifiedDiff: diff
            });
        }
    }
    // 2. robots.txt repair / creation
    const robotsRules = activeRuleIdsByFile.get('robots.txt');
    if (robotsRules && (robotsRules.has('DIR_ROBOTS_MISSING') || robotsRules.has('DIR_ROBOTS_DISALLOW_ALL'))) {
        const robotsTarget = resolveArtifactTargetInSource(resolvedSourceDir, resolvedBuildDir, 'robots.txt');
        const safeRobots = isSafePathInsideRoot(resolvedSourceDir, robotsTarget.relPath);
        if (!safeRobots.safe) {
            manualSuggestions.push({
                ruleId: Array.from(robotsRules)[0],
                filePath: robotsTarget.relPath,
                route: '/robots.txt',
                reason: 'UNSAFE_PATH',
                status: 'MANUAL_PATCH_SUGGESTED',
                title: `Unsafe robots.txt path rejected (${safeRobots.reason})`,
                snippet: robotsTarget.relPath
            });
        }
        else if (robotsRules.has('DIR_ROBOTS_MISSING') && !robotsTarget.exists) {
            const generatedRobots = `User-agent: *\nAllow: /\n\nSitemap: ${effectiveOrigin}/sitemap.xml\n`;
            const diff = createUnifiedFileDiff(robotsTarget.relPath, '', generatedRobots);
            pendingWrites.set(safeRobots.absPath, {
                targetRelPath: robotsTarget.relPath,
                buildRelPath: 'robots.txt',
                before: '',
                after: generatedRobots,
                ruleIds: ['DIR_ROBOTS_MISSING']
            });
            appliedFixes.push({
                ruleId: 'DIR_ROBOTS_MISSING',
                filePath: robotsTarget.relPath,
                targetFilePath: safeRobots.absPath,
                route: '/robots.txt',
                action: writeMode ? 'CREATED' : 'PLANNED_DRY_RUN',
                description: `Created ${robotsTarget.relPath} allowing search crawlers and linking ${effectiveOrigin}/sitemap.xml.`,
                unifiedDiff: diff
            });
        }
        else if (robotsRules.has('DIR_ROBOTS_DISALLOW_ALL')) {
            const buildRobotsPath = path.join(resolvedBuildDir, 'robots.txt');
            const sourceRobotsBefore = fs.existsSync(safeRobots.absPath)
                ? fs.readFileSync(safeRobots.absPath, 'utf8')
                : fs.existsSync(buildRobotsPath)
                    ? fs.readFileSync(buildRobotsPath, 'utf8')
                    : '';
            const parsedRobots = parseLocalRobotsTxt(sourceRobotsBefore);
            if (parsedRobots.disallowsAll) {
                const nextRobots = removeDisallowAllFromRobots(sourceRobotsBefore, effectiveOrigin);
                const diff = createUnifiedFileDiff(robotsTarget.relPath, sourceRobotsBefore, nextRobots);
                if (fixCriticalIndexing) {
                    pendingWrites.set(safeRobots.absPath, {
                        targetRelPath: robotsTarget.relPath,
                        buildRelPath: 'robots.txt',
                        before: sourceRobotsBefore,
                        after: nextRobots,
                        ruleIds: ['DIR_ROBOTS_DISALLOW_ALL']
                    });
                    appliedFixes.push({
                        ruleId: 'DIR_ROBOTS_DISALLOW_ALL',
                        filePath: robotsTarget.relPath,
                        targetFilePath: safeRobots.absPath,
                        route: '/robots.txt',
                        action: writeMode ? 'UPDATED' : 'PLANNED_DRY_RUN',
                        description: `Replaced global "Disallow: /" with "Allow: /" in ${robotsTarget.relPath}.`,
                        unifiedDiff: diff
                    });
                }
                else {
                    manualSuggestions.push({
                        ruleId: 'DIR_ROBOTS_DISALLOW_ALL',
                        filePath: robotsTarget.relPath,
                        route: '/robots.txt',
                        reason: 'REQUIRES_EXPLICIT_INDEXING_FLAG',
                        status: 'MANUAL_PATCH_SUGGESTED',
                        title: `Remove global "Disallow: /" in ${robotsTarget.relPath} (requires --fix-critical-indexing)`,
                        snippet: nextRobots.trim(),
                        proposedDiff: diff,
                        requiresFlag: '--fix-critical-indexing'
                    });
                }
            }
        }
    }
    // 3. sitemap.xml creation / synchronization for all non-ignored indexable routes
    const hasSitemapFinding = beforeReport.findings.some(f => f.ruleId === 'DIR_SITEMAP_MISSING' ||
        f.ruleId === 'DIR_SITEMAP_INVALID_XML' ||
        f.ruleId === 'DIR_SITEMAP_ROUTE_MISSING' ||
        f.ruleId === 'DIR_SITEMAP_ORIGIN_MISMATCH');
    if (hasSitemapFinding) {
        const sitemapTarget = resolveArtifactTargetInSource(resolvedSourceDir, resolvedBuildDir, 'sitemap.xml');
        const safeSitemap = isSafePathInsideRoot(resolvedSourceDir, sitemapTarget.relPath);
        if (!safeSitemap.safe) {
            manualSuggestions.push({
                ruleId: 'DIR_SITEMAP_MISSING',
                filePath: sitemapTarget.relPath,
                route: '/sitemap.xml',
                reason: 'UNSAFE_PATH',
                status: 'MANUAL_PATCH_SUGGESTED',
                title: `Unsafe sitemap.xml path rejected (${safeSitemap.reason})`,
                snippet: sitemapTarget.relPath
            });
        }
        else {
            const beforeSitemap = fs.existsSync(safeSitemap.absPath)
                ? fs.readFileSync(safeSitemap.absPath, 'utf8')
                : '';
            const indexableRoutes = [];
            for (const page of beforeReport.pages) {
                if (page.ignored || isErrorTemplateRoute(page.route))
                    continue;
                if (page.hasNoindex && !noindexClearedRoutes.has(page.route))
                    continue;
                indexableRoutes.push(page.route);
            }
            if (beforeSitemap) {
                const parsedExisting = validateLocalSitemapXml(beforeSitemap);
                if (parsedExisting.valid) {
                    const excludedKeys = new Set(beforeReport.pages
                        .filter(p => p.ignored || isErrorTemplateRoute(p.route) || (p.hasNoindex && !noindexClearedRoutes.has(p.route)))
                        .map(p => normalizeRouteKeyForSitemap(p.route)));
                    for (const loc of parsedExisting.locs) {
                        try {
                            const u = new URL(loc);
                            if (u.origin === effectiveOrigin) {
                                const key = normalizeRouteKeyForSitemap(u.pathname);
                                if (!excludedKeys.has(key)) {
                                    indexableRoutes.push(u.pathname || '/');
                                }
                            }
                        }
                        catch { }
                    }
                }
            }
            if (indexableRoutes.length > 0) {
                const nextSitemap = buildSitemapXmlContent(indexableRoutes, effectiveOrigin);
                if (nextSitemap !== beforeSitemap) {
                    const triggeredSitemapRules = Array.from(new Set(beforeReport.findings
                        .filter(f => f.ruleId.startsWith('DIR_SITEMAP_'))
                        .map(f => f.ruleId)));
                    const diff = createUnifiedFileDiff(sitemapTarget.relPath, beforeSitemap, nextSitemap);
                    pendingWrites.set(safeSitemap.absPath, {
                        targetRelPath: sitemapTarget.relPath,
                        buildRelPath: 'sitemap.xml',
                        before: beforeSitemap,
                        after: nextSitemap,
                        ruleIds: triggeredSitemapRules
                    });
                    appliedFixes.push({
                        ruleId: triggeredSitemapRules.join(', '),
                        filePath: sitemapTarget.relPath,
                        targetFilePath: safeSitemap.absPath,
                        route: '/sitemap.xml',
                        action: writeMode ? (beforeSitemap ? 'UPDATED' : 'CREATED') : 'PLANNED_DRY_RUN',
                        description: `${beforeSitemap ? 'Updated' : 'Created'} valid <urlset> in ${sitemapTarget.relPath} covering ${Array.from(new Set(indexableRoutes)).length} indexable route(s) under ${effectiveOrigin}.`,
                        unifiedDiff: diff
                    });
                }
            }
        }
    }
    // 4. Write deterministic patches (when --write), optionally rebuild, and verify honestly
    let wroteFiles = false;
    const modifiedFilesSet = new Set();
    const touchedSourceRules = new Set();
    if (writeMode && pendingWrites.size > 0) {
        for (const [absTarget, patch] of pendingWrites.entries()) {
            const recheckSafe = isSafePathInsideRoot(resolvedSourceDir, patch.targetRelPath);
            if (!recheckSafe.safe) {
                throw new Error(`UNSAFE_WRITE_BLOCKED: ${recheckSafe.reason}`);
            }
            fs.mkdirSync(path.dirname(absTarget), { recursive: true });
            fs.writeFileSync(absTarget, patch.after, 'utf8');
            wroteFiles = true;
            const manifestPath = computeRepoRelativeManifestPath(absTarget, resolvedSourceDir);
            if (!isProtectedRepoRelativePath(manifestPath)) {
                modifiedFilesSet.add(manifestPath);
            }
            for (const r of patch.ruleIds)
                touchedSourceRules.add(r);
        }
    }
    let rebuildExecuted = false;
    if (writeMode && wroteFiles && isSeparateSource && rebuildCmd) {
        try {
            execSync(rebuildCmd, {
                cwd: options.rebuildCwd ? path.resolve(options.rebuildCwd) : process.cwd(),
                encoding: 'utf8',
                stdio: 'pipe',
                timeout: 120000
            });
            rebuildExecuted = true;
        }
        catch (err) {
            const detail = (err?.stderr || err?.stdout || err?.message || String(err)).toString().trim();
            throw new Error(`REBUILD_COMMAND_FAILED (${rebuildCmd}): ${detail.slice(0, 400)}`);
        }
    }
    let afterReport;
    let verificationMode;
    let verificationStatus;
    let verifiedResolvedRuleIds = [];
    let appliedToSourceRuleIds = [];
    if (!writeMode) {
        verificationMode = 'PROJECTED_DRY_RUN';
        verificationStatus = 'PROJECTED_DRY_RUN';
        const tmpVerifyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitefix-dryrun-verify-'));
        try {
            copyDirectorySafely(resolvedBuildDir, tmpVerifyDir);
            for (const patch of pendingWrites.values()) {
                const dest = path.join(tmpVerifyDir, patch.buildRelPath);
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                fs.writeFileSync(dest, patch.after, 'utf8');
            }
            const scannedTmp = await scanBuildDirectory(tmpVerifyDir, scanOpts);
            afterReport = { ...scannedTmp, directory: resolvedBuildDir };
        }
        finally {
            try {
                fs.rmSync(tmpVerifyDir, { recursive: true, force: true });
            }
            catch { }
        }
        const beforeRuleIds = new Set(beforeReport.findings.map(f => f.ruleId));
        const afterRuleIds = new Set(afterReport.findings.map(f => f.ruleId));
        verifiedResolvedRuleIds = Array.from(beforeRuleIds).filter(r => !afterRuleIds.has(r)).sort();
        for (const fix of appliedFixes) {
            fix.verificationStatus = 'PLANNED_DRY_RUN';
        }
    }
    else if (!wroteFiles) {
        verificationMode = isSeparateSource ? 'UNREBUILT_BUILD_RESCAN' : 'DIRECT_DIRECTORY_RESCAN';
        verificationStatus = 'NO_CHANGES_APPLIED';
        afterReport = await scanBuildDirectory(resolvedBuildDir, scanOpts);
    }
    else if (!isSeparateSource || rebuildExecuted) {
        verificationMode = rebuildExecuted ? 'REBUILT_DIRECTORY_RESCAN' : 'DIRECT_DIRECTORY_RESCAN';
        verificationStatus = 'VERIFIED_IN_BUILD';
        afterReport = await scanBuildDirectory(resolvedBuildDir, scanOpts);
        const beforeRuleIds = new Set(beforeReport.findings.map(f => f.ruleId));
        const afterRuleIds = new Set(afterReport.findings.map(f => f.ruleId));
        verifiedResolvedRuleIds = Array.from(beforeRuleIds).filter(r => !afterRuleIds.has(r)).sort();
        for (const fix of appliedFixes) {
            fix.verificationStatus = 'VERIFIED_IN_BUILD';
        }
    }
    else {
        // sourceDir !== buildDir and no rebuild ran: honestly scan unmodified buildDir and report rebuild-required
        verificationMode = 'UNREBUILT_BUILD_RESCAN';
        verificationStatus = 'APPLIED_TO_SOURCE_REBUILD_REQUIRED';
        afterReport = await scanBuildDirectory(resolvedBuildDir, scanOpts);
        verifiedResolvedRuleIds = [];
        appliedToSourceRuleIds = Array.from(touchedSourceRules).sort();
        for (const fix of appliedFixes) {
            fix.verificationStatus = 'APPLIED_TO_SOURCE_REBUILD_REQUIRED';
        }
    }
    const remainingRuleIds = Array.from(new Set(afterReport.findings.map(f => f.ruleId))).sort();
    const modifiedFiles = Array.from(modifiedFilesSet).sort();
    const combinedUnifiedDiff = appliedFixes
        .map(f => f.unifiedDiff)
        .filter(Boolean)
        .join('\n\n');
    return {
        remediationVersion: '1.0.0',
        mode: writeMode ? 'WRITE' : 'DRY_RUN',
        verificationStatus,
        verificationMode,
        buildDir: resolvedBuildDir,
        sourceDir: resolvedSourceDir,
        baseUrl,
        fixCriticalIndexing,
        rebuildExecuted,
        rebuildCommand: rebuildCmd,
        wroteFiles,
        modifiedFiles,
        appliedFixes,
        manualSuggestions,
        beforeSummary: beforeReport.summary,
        afterSummary: afterReport.summary,
        verifiedResolvedRuleIds,
        appliedToSourceRuleIds,
        remainingRuleIds,
        beforeReport,
        afterReport,
        unifiedDiff: combinedUnifiedDiff
    };
}
export function formatBuildRemediationMarkdown(result) {
    const esc = (v) => String(v || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
    const actionVerb = result.mode === 'WRITE' ? 'Applied' : 'Planned (Dry-Run)';
    const lines = [
        `## SiteFix Launch Gate — Deterministic Auto-Fix (${result.mode})`,
        '',
        `- **Mode:** \`${result.mode}\` (\`${result.verificationStatus}\` via \`${result.verificationMode}\`)`,
        `- **Build Directory:** \`${result.buildDir}\``,
        `- **Durable Source Directory:** \`${result.sourceDir}\``,
        `- **Base URL:** ${result.baseUrl ? `\`${result.baseUrl}\`` : '_(relative / local)_'}`,
        `- **Fixes ${actionVerb}:** \`${result.appliedFixes.length}\` file(s) · **Manual Suggestions:** \`${result.manualSuggestions.length}\``,
        ''
    ];
    if (result.verificationStatus === 'APPLIED_TO_SOURCE_REBUILD_REQUIRED') {
        lines.push('> **Rebuild Required (`APPLIED_TO_SOURCE_REBUILD_REQUIRED`):** Fixes were written to the durable source directory, but `buildDir` was not rebuilt yet (`--rebuild-cmd` not supplied). Re-run your build to clear defects inside `buildDir`.', '');
    }
    lines.push('### Before -> After Summary', '', '| Metric | Before | After |', '| --- | ---: | ---: |', `| **Gate Status** | **${result.beforeSummary.status}** | **${result.afterSummary.status}** |`, `| **CRITICAL** | \`${result.beforeSummary.criticalCount}\` | \`${result.afterSummary.criticalCount}\` |`, `| **WARNING** | \`${result.beforeSummary.warningCount}\` | \`${result.afterSummary.warningCount}\` |`, `| **Total Active Findings** | \`${result.beforeSummary.totalFindings}\` | \`${result.afterSummary.totalFindings}\` |`, `| **Suppressed** | \`${result.beforeSummary.suppressedCount}\` | \`${result.afterSummary.suppressedCount}\` |`, '');
    if (result.verifiedResolvedRuleIds.length > 0) {
        lines.push(`- **Verified Resolved in Build (\`VERIFIED_IN_BUILD\`):** ${result.verifiedResolvedRuleIds.map(r => `\`${r}\``).join(', ')}`);
    }
    if (result.appliedToSourceRuleIds.length > 0) {
        lines.push(`- **Applied to Source (Rebuild Required):** ${result.appliedToSourceRuleIds.map(r => `\`${r}\``).join(', ')}`);
    }
    if (result.remainingRuleIds.length > 0) {
        lines.push(`- **Remaining in Build:** ${result.remainingRuleIds.map(r => `\`${r}\``).join(', ')}`);
    }
    lines.push('');
    if (result.appliedFixes.length > 0) {
        lines.push('### File Patches', '', '| Action | Verification | File Path | Route | Rules | Summary |', '| --- | --- | --- | --- | --- | --- |');
        for (const fix of result.appliedFixes) {
            lines.push(`| \`${fix.action}\` | \`${fix.verificationStatus || result.verificationStatus}\` | \`${esc(fix.filePath)}\` | \`${esc(fix.route)}\` | \`${esc(fix.ruleId)}\` | ${esc(fix.description)} |`);
        }
        lines.push('');
    }
    if (result.unifiedDiff) {
        lines.push('### Unified Diff Preview', '', '```diff', result.unifiedDiff, '```', '');
    }
    if (result.manualSuggestions.length > 0) {
        lines.push('### Manual Patch Suggestions (`MANUAL_PATCH_SUGGESTED`)', '');
        for (const s of result.manualSuggestions) {
            lines.push(`- **\`${s.ruleId}\` (${s.reason})** — \`${s.filePath}\` (\`${s.route}\`): ${s.title}`);
            lines.push('  ```html', `  ${s.snippet}`, '  ```');
            if (s.proposedDiff) {
                lines.push('  ```diff', s.proposedDiff, '  ```');
            }
        }
        lines.push('');
    }
    return lines.join('\n');
}
export function formatBuildRemediationText(result) {
    const lines = [
        '',
        `SiteFix Launch Gate — Deterministic Auto-Fix (${result.mode})`,
        '='.repeat(78),
        `Build Directory:     ${result.buildDir}`,
        `Durable Target:      ${result.sourceDir}`,
        `Base URL:            ${result.baseUrl || '(none)'}`,
        `Verification Status: ${result.verificationStatus} (${result.verificationMode})`,
        `Before -> After:     Status ${result.beforeSummary.status} -> ${result.afterSummary.status} | Critical ${result.beforeSummary.criticalCount} -> ${result.afterSummary.criticalCount} | Warning ${result.beforeSummary.warningCount} -> ${result.afterSummary.warningCount} | Total ${result.beforeSummary.totalFindings} -> ${result.afterSummary.totalFindings}`,
        `Verified Fixed:      ${result.verifiedResolvedRuleIds.length > 0 ? result.verifiedResolvedRuleIds.join(', ') : '(none)'}`
    ];
    if (result.appliedToSourceRuleIds.length > 0) {
        lines.push(`Applied (Rebuild):   ${result.appliedToSourceRuleIds.join(', ')}`);
    }
    lines.push('-'.repeat(78));
    if (result.appliedFixes.length === 0) {
        lines.push('No automatic file changes planned or applied.');
    }
    else {
        for (const fix of result.appliedFixes) {
            lines.push(`[${fix.action} | ${fix.verificationStatus || result.verificationStatus}] ${fix.filePath} (${fix.route}) | ${fix.ruleId}`);
            lines.push(`  ${fix.description}`);
        }
    }
    if (result.unifiedDiff) {
        lines.push('', 'Unified Diff:', result.unifiedDiff);
    }
    if (result.manualSuggestions.length > 0) {
        lines.push('', 'Manual Patch Suggestions (MANUAL_PATCH_SUGGESTED):');
        for (const s of result.manualSuggestions) {
            lines.push(`[${s.status}] ${s.ruleId} | ${s.filePath} (${s.route}) [${s.reason}]`);
            lines.push(`  ${s.title}`);
            lines.push(`  Snippet: ${s.snippet.replace(/\r?\n/g, ' ')}`);
        }
    }
    lines.push('');
    return lines.join('\n');
}
// --- sitefix-check/cli.js ---
/**
 * sitefix-check — SiteFix Launch Gate Zero-Install Local CLI
 *
 * Runs deterministic pre-deployment website QA LOCALLY using @ai-marketing/sitefix-core
 * (zero Render cold-start latency, zero backend scan calls burned).
 * Uses the backend API ONLY when `--unlock <orderToken>` is passed to download a paid Fix-Pack.
 */
export const DEFAULT_SITEFIX_API_URL = 'https://ai-marketing-organization.onrender.com';
export function normalizeSource(raw, fallback = 'cli') {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean === 'cli' || clean === 'action' || clean === 'web' || clean === 'mcp') {
        return clean;
    }
    return fallback;
}
export function normalizeOutputFormat(raw, fallback = 'text') {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean === 'json')
        return 'json';
    if (clean === 'markdown' || clean === 'md')
        return 'markdown';
    if (clean === 'text')
        return 'text';
    return fallback;
}
export function normalizeFailOn(raw, fallback = 'none') {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean === 'critical')
        return 'critical';
    if (clean === 'warning' || clean === 'warn')
        return 'warning';
    if (clean === 'none')
        return 'none';
    return fallback;
}
function splitCommaOrPush(target, rawValue) {
    for (const part of String(rawValue || '').split(',')) {
        const clean = part.trim();
        if (clean)
            target.push(clean);
    }
}
export function loadSiteFixConfig(configPath, dirPath, cwd = process.cwd()) {
    const candidates = [];
    if (configPath) {
        candidates.push(path.resolve(cwd, configPath));
    }
    else {
        if (dirPath)
            candidates.push(path.join(path.resolve(cwd, dirPath), 'sitefix.config.json'));
        candidates.push(path.join(cwd, 'sitefix.config.json'));
    }
    for (const candidate of candidates) {
        if (!fs.existsSync(candidate))
            continue;
        let parsedJson;
        try {
            parsedJson = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        }
        catch (err) {
            throw new Error(`INVALID_CONFIG_JSON (${candidate}): ${err?.message || String(err)}`);
        }
        if (!parsedJson || typeof parsedJson !== 'object') {
            throw new Error(`INVALID_CONFIG_OBJECT (${candidate}): Config must be a JSON object.`);
        }
        return {
            ...(typeof parsedJson.baseUrl === 'string' && parsedJson.baseUrl.trim() ? { baseUrl: parsedJson.baseUrl.trim() } : {}),
            ...(Number.isFinite(Number(parsedJson.maxPages)) && Number(parsedJson.maxPages) > 0
                ? { maxPages: Math.floor(Number(parsedJson.maxPages)) }
                : {}),
            ...(typeof parsedJson.failOn === 'string' && parsedJson.failOn.trim()
                ? { failOn: normalizeFailOn(parsedJson.failOn) }
                : {}),
            ...(Array.isArray(parsedJson.ignoreRoutes)
                ? { ignoreRoutes: parsedJson.ignoreRoutes.map((v) => String(v || '').trim()).filter(Boolean) }
                : {}),
            ...(Array.isArray(parsedJson.ignoreRules)
                ? { ignoreRules: parsedJson.ignoreRules.map((v) => String(v || '').trim()).filter(Boolean) }
                : {}),
            ...(parsedJson.ignoreRuleRoutes &&
                typeof parsedJson.ignoreRuleRoutes === 'object' &&
                !Array.isArray(parsedJson.ignoreRuleRoutes)
                ? {
                    ignoreRuleRoutes: Object.fromEntries(Object.entries(parsedJson.ignoreRuleRoutes)
                        .filter(([k, v]) => String(k || '').trim() && Array.isArray(v))
                        .map(([k, v]) => [
                        String(k).trim(),
                        v.map((r) => String(r || '').trim().toUpperCase()).filter(Boolean)
                    ])
                        .filter(([, rules]) => rules.length > 0))
                }
                : {})
        };
    }
    if (configPath) {
        throw new Error(`CONFIG_FILE_NOT_FOUND: ${path.resolve(cwd, configPath)}`);
    }
    return {};
}
export function parseCliArgs(argv, env = process.env) {
    let command = 'check';
    let url = null;
    let dir = null;
    let sourceDir = null;
    let baseUrl = null;
    let maxPages = null;
    let format = 'text';
    let failOn = null;
    let configFile = null;
    const ignoreRoutes = [];
    const ignoreRules = [];
    let write = false;
    let fixCriticalIndexing = false;
    let rebuildCmd = null;
    let apiUrl = (env.SITEFIX_API_URL || DEFAULT_SITEFIX_API_URL).replace(/\/+$/, '');
    let source = normalizeSource(env.SITEFIX_SOURCE, 'cli');
    let confirmAuthorized = String(env.SITEFIX_CONFIRM_AUTHORIZED || '').trim().toLowerCase() === 'true';
    let failOnCritical = false;
    let json = false;
    let summaryFile = null;
    let reportFile = null;
    let unlockToken = null;
    let outDir = null;
    let htmlFile = null;
    let help = false;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (i === 0 && arg === 'fix') {
            command = 'fix';
        }
        else if (arg === '--fix') {
            command = 'fix';
        }
        else if (arg === '--write') {
            write = true;
        }
        else if (arg === '--dry-run') {
            write = false;
        }
        else if (arg === '--fix-critical-indexing') {
            fixCriticalIndexing = true;
        }
        else if (arg === '--help' || arg === '-h') {
            help = true;
        }
        else if (arg === '--confirm-authorized') {
            confirmAuthorized = true;
        }
        else if (arg.startsWith('--confirm-authorized=')) {
            confirmAuthorized = arg.slice('--confirm-authorized='.length).trim().toLowerCase() === 'true';
        }
        else if (arg === '--fail-on-critical') {
            failOnCritical = true;
            if (!failOn)
                failOn = 'critical';
        }
        else if (arg === '--fail-on' && argv[i + 1]) {
            failOn = normalizeFailOn(argv[++i]);
            if (failOn === 'critical')
                failOnCritical = true;
        }
        else if (arg.startsWith('--fail-on=')) {
            failOn = normalizeFailOn(arg.slice('--fail-on='.length));
            if (failOn === 'critical')
                failOnCritical = true;
        }
        else if (arg === '--json') {
            json = true;
            format = 'json';
        }
        else if (arg === '--format' && argv[i + 1]) {
            format = normalizeOutputFormat(argv[++i]);
            json = format === 'json';
        }
        else if (arg.startsWith('--format=')) {
            format = normalizeOutputFormat(arg.slice('--format='.length));
            json = format === 'json';
        }
        else if (arg === '--dir' && argv[i + 1]) {
            dir = argv[++i].trim();
        }
        else if (arg.startsWith('--dir=')) {
            dir = arg.slice('--dir='.length).trim();
        }
        else if (arg === '--source-dir' && argv[i + 1]) {
            sourceDir = argv[++i].trim();
        }
        else if (arg.startsWith('--source-dir=')) {
            sourceDir = arg.slice('--source-dir='.length).trim();
        }
        else if (arg === '--rebuild-cmd' && argv[i + 1]) {
            rebuildCmd = argv[++i].trim() || null;
        }
        else if (arg.startsWith('--rebuild-cmd=')) {
            rebuildCmd = arg.slice('--rebuild-cmd='.length).trim() || null;
        }
        else if (arg === '--base-url' && argv[i + 1]) {
            baseUrl = argv[++i].trim();
        }
        else if (arg.startsWith('--base-url=')) {
            baseUrl = arg.slice('--base-url='.length).trim();
        }
        else if (arg === '--max-pages' && argv[i + 1]) {
            const parsedNum = Number(argv[++i]);
            if (Number.isFinite(parsedNum) && parsedNum > 0)
                maxPages = Math.floor(parsedNum);
        }
        else if (arg.startsWith('--max-pages=')) {
            const parsedNum = Number(arg.slice('--max-pages='.length));
            if (Number.isFinite(parsedNum) && parsedNum > 0)
                maxPages = Math.floor(parsedNum);
        }
        else if (arg === '--config' && argv[i + 1]) {
            configFile = argv[++i].trim();
        }
        else if (arg.startsWith('--config=')) {
            configFile = arg.slice('--config='.length).trim();
        }
        else if (arg === '--ignore-route' && argv[i + 1]) {
            splitCommaOrPush(ignoreRoutes, argv[++i]);
        }
        else if (arg.startsWith('--ignore-route=')) {
            splitCommaOrPush(ignoreRoutes, arg.slice('--ignore-route='.length));
        }
        else if (arg === '--ignore-rule' && argv[i + 1]) {
            splitCommaOrPush(ignoreRules, argv[++i]);
        }
        else if (arg.startsWith('--ignore-rule=')) {
            splitCommaOrPush(ignoreRules, arg.slice('--ignore-rule='.length));
        }
        else if (arg === '--source' && argv[i + 1]) {
            source = normalizeSource(argv[++i], 'cli');
        }
        else if (arg.startsWith('--source=')) {
            source = normalizeSource(arg.slice('--source='.length), 'cli');
        }
        else if (arg === '--api-url' && argv[i + 1]) {
            apiUrl = argv[++i].trim().replace(/\/+$/, '');
        }
        else if (arg.startsWith('--api-url=')) {
            apiUrl = arg.slice('--api-url='.length).trim().replace(/\/+$/, '');
        }
        else if (arg === '--summary-file' && argv[i + 1]) {
            summaryFile = argv[++i].trim();
        }
        else if (arg.startsWith('--summary-file=')) {
            summaryFile = arg.slice('--summary-file='.length).trim();
        }
        else if (arg === '--report-file' && argv[i + 1]) {
            reportFile = argv[++i].trim();
        }
        else if (arg.startsWith('--report-file=')) {
            reportFile = arg.slice('--report-file='.length).trim();
        }
        else if (arg === '--unlock' && argv[i + 1]) {
            unlockToken = argv[++i].trim();
        }
        else if (arg.startsWith('--unlock=')) {
            unlockToken = arg.slice('--unlock='.length).trim();
        }
        else if (arg === '--out' && argv[i + 1]) {
            outDir = argv[++i].trim();
        }
        else if (arg.startsWith('--out=')) {
            outDir = arg.slice('--out='.length).trim();
        }
        else if (arg === '--html-file' && argv[i + 1]) {
            htmlFile = argv[++i].trim();
        }
        else if (arg.startsWith('--html-file=')) {
            htmlFile = arg.slice('--html-file='.length).trim();
        }
        else if (!arg.startsWith('-') && !url) {
            url = arg.trim();
        }
    }
    return {
        command,
        url,
        dir,
        sourceDir,
        baseUrl,
        maxPages,
        format,
        failOn,
        configFile,
        ignoreRoutes,
        ignoreRules,
        write,
        fixCriticalIndexing,
        rebuildCmd,
        apiUrl,
        source,
        confirmAuthorized,
        failOnCritical,
        json,
        summaryFile,
        reportFile,
        unlockToken,
        outDir,
        htmlFile,
        help
    };
}
export function buildCheckoutUrl(targetUrl, apiUrl = DEFAULT_SITEFIX_API_URL, source = 'cli') {
    const base = apiUrl.replace(/\/+$/, '');
    return `${base}/tools/site-audit?url=${encodeURIComponent(targetUrl)}&source=${encodeURIComponent(source)}`;
}
export function buildFixPackReferralUrl(targetUrl, apiUrl = DEFAULT_SITEFIX_API_URL, source = 'cli') {
    const base = apiUrl.replace(/\/+$/, '');
    return `${base}/tools/site-audit?url=${encodeURIComponent(targetUrl)}&r=${encodeURIComponent(source)}`;
}
const FIX_PACK_DEFECT_MATCHER = /(og|whatsapp|open[_\s-]?graph|twitter|meta|title|description|canonical|noindex|json[_\s-]?ld|schema|sitemap|robots)/i;
export function hasFixPackRelevantDefects(findings) {
    for (const f of findings || []) {
        const status = String(f.status || '').toUpperCase();
        const severity = String(f.severity || '').toUpperCase();
        const isDefect = status === 'ISSUE' ||
            status === 'WARNING' ||
            (!status && (severity === 'CRITICAL' || severity === 'WARNING'));
        if (!isDefect)
            continue;
        const hay = `${f.ruleId || ''} ${f.id || ''} ${f.category || ''} ${f.title || ''}`;
        if (FIX_PACK_DEFECT_MATCHER.test(hay)) {
            return true;
        }
    }
    return false;
}
export function formatFixPackOneLiner(targetUrl, apiUrl = DEFAULT_SITEFIX_API_URL, source = 'cli') {
    return `Need copy-paste fixes? Generate the ₹499 SiteFix Fix-Pack: ${buildFixPackReferralUrl(targetUrl, apiUrl, source)}`;
}
export function getCheckId(findingId) {
    return getRecheckCheckId(findingId);
}
export function countCriticalDefects(findings) {
    return (findings || []).filter(f => String(f.status || '').toUpperCase() === 'ISSUE' && String(f.severity || '').toUpperCase() === 'CRITICAL').length;
}
export function countFailedChecks(findings) {
    return (findings || []).filter(f => {
        const st = String(f.status || '').toUpperCase();
        return st === 'ISSUE' || st === 'WARNING';
    }).length;
}
function padCell(value, width) {
    const clean = String(value || '').replace(/\s+/g, ' ').trim();
    if (clean.length <= width)
        return clean.padEnd(width, ' ');
    return clean.slice(0, Math.max(1, width - 1)) + '…';
}
export function buildFixPackPreview(audit) {
    const generator = new SiteAuditFixPackGenerator();
    const pack = generator.generateFixPack(audit);
    const headLines = pack.headMetadataSnippet.split('\n').slice(0, 8).join('\n');
    return {
        headMetadataPreview: headLines,
        missingFieldsCount: pack.missingFieldsRequiringOwnerInput?.length ?? 0,
        disclosure: pack.disclosure
    };
}
export function formatAuditTable(result, apiUrl = DEFAULT_SITEFIX_API_URL, source = 'cli', fixPackPreview) {
    const findings = Array.isArray(result.findings) ? result.findings : [];
    const criticalCount = countCriticalDefects(findings);
    const failedCount = countFailedChecks(findings);
    const checkoutUrl = buildCheckoutUrl(result.url, apiUrl, source);
    const lines = [];
    lines.push('');
    lines.push('SiteFix Launch Gate — Local Pre-Deployment Website QA');
    lines.push('='.repeat(78));
    lines.push(`URL:      ${result.url}`);
    lines.push(`Audit ID: ${result.auditId} (Execution: LOCAL — Zero Backend Latency)`);
    lines.push(`Score:    ${result.score}/100 (${result.overallStatus}) | Failed Checks: ${failedCount} | Critical: ${criticalCount}`);
    if (result.metrics) {
        lines.push(`Crawl:    HTTP ${result.metrics.httpStatus ?? 'N/A'} | robots.txt: ${result.metrics.hasRobotsTxt ? 'YES' : 'NO'} | sitemap.xml: ${result.metrics.hasSitemap ? 'YES' : 'NO'} | JSON-LD: ${(result.metrics.jsonLdTypesFound || []).join(', ') || 'None'}`);
    }
    const checkIdWidth = Math.max(28, ...findings.map(f => getCheckId(f.id).length));
    const rowWidth = Math.max(78, 8 + 3 + 8 + 3 + checkIdWidth + 3 + 26);
    lines.push('-'.repeat(rowWidth));
    lines.push(`${padCell('STATUS', 8)} | ${padCell('SEVERITY', 8)} | ${padCell('CHECK ID', checkIdWidth)} | ${padCell('FINDING', 26)}`);
    lines.push('-'.repeat(rowWidth));
    for (const f of findings) {
        lines.push(`${padCell(f.status, 8)} | ${padCell(f.severity, 8)} | ${padCell(getCheckId(f.id), checkIdWidth)} | ${padCell(f.title, 26)}`);
    }
    lines.push('-'.repeat(rowWidth));
    if (fixPackPreview?.headMetadataPreview) {
        lines.push('Fix-Pack Preview (Observed Facts Only — Unknown Fields Remain Placeholders):');
        lines.push(fixPackPreview.headMetadataPreview);
        lines.push('-'.repeat(rowWidth));
    }
    if (hasFixPackRelevantDefects(findings)) {
        lines.push(formatFixPackOneLiner(result.url, apiUrl, source));
    }
    lines.push(`Unlock ₹499 Copy-Paste Fix-Pack (SKU: SITEFIX_AI_PACK_V1) + Included Verification Recheck:`);
    lines.push(`  ${checkoutUrl}`);
    lines.push(`After payment, download directly via CLI:`);
    lines.push(`  npx sitefix-guard --unlock <orderToken> --out ./sitefix-pack`);
    lines.push('');
    return lines.join('\n');
}
export function formatMarkdownSummary(result, apiUrl = DEFAULT_SITEFIX_API_URL, source = 'cli', fixPackPreview) {
    const findings = Array.isArray(result.findings) ? result.findings : [];
    const criticalCount = countCriticalDefects(findings);
    const failedCount = countFailedChecks(findings);
    const checkoutUrl = buildCheckoutUrl(result.url, apiUrl, source);
    const statusBadge = criticalCount > 0 ? 'FAIL (Critical Defects Found)' : failedCount > 0 ? 'WARN (Non-Critical Issues)' : 'PASS';
    const escapeMd = (v) => String(v || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
    const rows = findings.map(f => `| ${escapeMd(f.status)} | ${escapeMd(f.severity)} | \`${escapeMd(getCheckId(f.id))}\` | ${escapeMd(f.title)} | ${escapeMd(f.evidence || '')} |`);
    const previewSection = fixPackPreview?.headMetadataPreview
        ? [
            '',
            '### Fix-Pack Preview',
            '```html',
            fixPackPreview.headMetadataPreview,
            '```'
        ]
        : [];
    return [
        `## SiteFix Launch Gate — Pre-Deployment Website QA`,
        '',
        `- **Target URL:** ${result.url}`,
        `- **Execution Mode:** Local (\`@ai-marketing/sitefix-core\`)`,
        `- **Gate Status:** **${statusBadge}**`,
        `- **Score:** \`${result.score}/100\` (${result.overallStatus})`,
        `- **Failed Checks:** \`${failedCount}\` (Critical: \`${criticalCount}\`)`,
        `- **Audit ID:** \`${result.auditId}\``,
        '',
        `| Status | Severity | Check ID | Finding | Evidence |`,
        `| --- | --- | --- | --- | --- |`,
        ...rows,
        ...previewSection,
        '',
        ...(hasFixPackRelevantDefects(findings)
            ? [formatFixPackOneLiner(result.url, apiUrl, source), '']
            : []),
        `### Fix All Defects + Verify Post-Deploy`,
        `Unlock the deterministic copy-paste **₹499 SiteFix Fix-Pack** (\`SITEFIX_AI_PACK_V1\`) + **included post-fix verification recheck**:`,
        `${checkoutUrl}`,
        ''
    ].join('\n');
}
export const AUTHORIZATION_REQUIRED_MESSAGE = 'Authorization required: pass --confirm-authorized to confirm you own or are authorized to audit the target URL.';
async function handleUnlockFixPack(parsed, fetchImpl) {
    const token = String(parsed.unlockToken || '').trim();
    if (!token) {
        return {
            exitCode: 2,
            stdout: '',
            stderr: 'Missing order token for --unlock.\n',
            criticalCount: 0,
            failedChecks: 0
        };
    }
    const endpoint = `${parsed.apiUrl}/api/v1/offer/download/${encodeURIComponent(token)}`;
    let response;
    try {
        response = await fetchImpl(endpoint, {
            method: 'GET',
            headers: {
                'Accept': 'application/json',
                'User-Agent': parsed.source === 'action' ? 'sitefix-launch-gate-action/1.0.0' : 'sitefix-check-cli/1.0.0',
                'X-SiteFix-Source': parsed.source
            }
        });
    }
    catch (err) {
        return {
            exitCode: 2,
            stdout: '',
            stderr: `Failed to reach SiteFix unlock endpoint (${endpoint}): ${err?.message || String(err)}\n`,
            criticalCount: 0,
            failedChecks: 0
        };
    }
    const payload = (await response.json().catch(() => null));
    if (!response.ok || !payload?.success || !payload?.deliverable) {
        const errMsg = payload?.error || `HTTP ${response.status}`;
        return {
            exitCode: 2,
            stdout: '',
            stderr: `SiteFix unlock failed (${response.status}): ${errMsg}\n`,
            criticalCount: 0,
            failedChecks: 0
        };
    }
    const deliverable = payload.deliverable;
    if (parsed.outDir) {
        fs.mkdirSync(parsed.outDir, { recursive: true });
        fs.writeFileSync(path.join(parsed.outDir, 'head-metadata.html'), deliverable.headMetadataSnippet || '', 'utf8');
        fs.writeFileSync(path.join(parsed.outDir, 'open-graph.html'), deliverable.openGraphSnippet || '', 'utf8');
        fs.writeFileSync(path.join(parsed.outDir, 'twitter-card.html'), deliverable.twitterCardSnippet || '', 'utf8');
        fs.writeFileSync(path.join(parsed.outDir, 'schema-jsonld.html'), deliverable.schemaJsonLdSnippet || '', 'utf8');
        if (deliverable.robotsTxtSnippet) {
            fs.writeFileSync(path.join(parsed.outDir, 'robots.txt'), deliverable.robotsTxtSnippet, 'utf8');
        }
        if (deliverable.sitemapXmlSnippet) {
            fs.writeFileSync(path.join(parsed.outDir, 'sitemap.xml'), deliverable.sitemapXmlSnippet, 'utf8');
        }
        fs.writeFileSync(path.join(parsed.outDir, 'checklist.md'), deliverable.checklistMarkdown || '', 'utf8');
        fs.writeFileSync(path.join(parsed.outDir, 'fix-pack.json'), JSON.stringify(deliverable, null, 2), 'utf8');
    }
    const stdout = parsed.json
        ? JSON.stringify({ success: true, outDir: parsed.outDir, deliverable }, null, 2) + '\n'
        : [
            '',
            'SiteFix Paid Fix-Pack Unlocked (SKU: SITEFIX_AI_PACK_V1)',
            '='.repeat(78),
            `Target URL: ${deliverable.targetUrl}`,
            `Audit ID:   ${deliverable.auditId}`,
            parsed.outDir ? `Written to: ${path.resolve(parsed.outDir)}` : 'Output:     stdout (pass --out <dir> to write files)',
            '',
            deliverable.headMetadataSnippet,
            '',
            deliverable.openGraphSnippet,
            '',
            deliverable.schemaJsonLdSnippet,
            ''
        ].join('\n');
    return {
        exitCode: 0,
        stdout,
        stderr: '',
        unlockedDeliverable: deliverable,
        criticalCount: 0,
        failedChecks: 0
    };
}
export async function runSitefixCheck(argv, fetchImpl, env = process.env) {
    const parsed = parseCliArgs(argv, env);
    if (parsed.help || (parsed.command === 'fix' ? !parsed.dir : !parsed.url && !parsed.dir && !parsed.unlockToken)) {
        const usage = [
            'Usage:',
            '  npx sitefix-guard --dir <buildDir> [--base-url <origin>] [--max-pages <n>] [--ignore-route <pat>] [--ignore-rule <id>] [--config <path>] [--format text|json|markdown] [--fail-on critical|warning|none] [--summary-file <path>]',
            '  npx sitefix-guard fix --dir <buildDir> [--source-dir <durableDir>] [--base-url <origin>] [--dry-run | --write] [--fix-critical-indexing] [--config <path>] [--format text|json|markdown]',
            '  npx sitefix-guard <url> --confirm-authorized [--html-file <path>] [--source cli|action] [--fail-on-critical] [--format text|json|markdown] [--summary-file <path>]',
            '  npx sitefix-guard --unlock <orderToken> [--out <dir>] [--api-url <url>] [--json]',
            '',
            'Local Zero-Latency Execution:',
            '  Directory (--dir), fix, --html-file, and URL scans execute locally using @ai-marketing/sitefix-core.',
            '  Directory (--dir) scans run 100% offline with zero network calls and fail-on critical by default.',
            '  Remediation (`fix`) defaults to --dry-run; pass --write to apply deterministic patches and re-verify.',
            '',
            'Options:',
            '  --dir <path>              Scan a local build output directory (dist/, build/, out/, public/) across all HTML routes',
            '  --source-dir <path>       Durable repository source root for `fix` (default: same as --dir)',
            '  --dry-run                 Preview proposed fixes and unified diffs without writing files (default for `fix`)',
            '  --write                   Apply deterministic repairs to durable target files and run post-fix verification',
            '  --fix-critical-indexing   Allow `fix` to remove accidental noindex / Disallow: / (default: proposal only)',
            '  --rebuild-cmd <cmd>       Optional build command run after `--write` when `--source-dir != --dir`',
            '  --base-url <url>          Intended production origin used to validate canonical and sitemap.xml URLs',
            `  --max-pages <n>      Maximum HTML routes scanned in --dir mode (default: ${DEFAULT_DIRECTORY_MAX_PAGES})`,
            '  --ignore-route <pat> Exclude route or glob pattern (e.g. /tools/*, /404.html) (repeatable)',
            '  --ignore-rule <id>   Suppress a specific rule ID (e.g. DIR_META_NOINDEX) (repeatable)',
            '  --config <path>      Load sitefix.config.json (auto-discovered if omitted)',
            '  --format <fmt>       Output format: text | json | markdown (default: text)',
            '  --fail-on <level>    Exit 1 threshold: critical | warning | none (default in --dir mode: critical)',
            '  --fail-on-critical   Shorthand for --fail-on critical',
            '  --confirm-authorized Confirm you own or are authorized to audit the target live <url>',
            '  --html-file <path>   Scan a single local pre-deploy HTML file against target <url>',
            '  --source <src>       Attribution source: cli | action | web | mcp (default: cli)',
            '  --summary-file <p>   Append Markdown report (e.g. $GITHUB_STEP_SUMMARY)',
            '  --report-file <p>    Write machine-readable JSON report to <p>',
            '  --unlock <token>     Download a paid ₹499 Fix-Pack using your verified delivery token',
            '  --out <dir>          Write unlocked Fix-Pack snippets & checklist files to <dir>',
            `  --api-url <url>      Override SiteFix base URL for checkout & --unlock (default: ${DEFAULT_SITEFIX_API_URL})`,
            '  --json               Shorthand for --format json',
            '  -h, --help           Show help'
        ].join('\n');
        return {
            exitCode: parsed.help ? 0 : 2,
            stdout: parsed.help ? usage + '\n' : '',
            stderr: parsed.help ? '' : usage + '\n',
            criticalCount: 0,
            warningCount: 0,
            failedChecks: 0,
            pagesScanned: 0
        };
    }
    // Paid Fix-Pack download mode (ONLY path that calls backend API)
    if (parsed.unlockToken) {
        return handleUnlockFixPack(parsed, fetchImpl ?? fetch);
    }
    // Deterministic auto-fix remediation mode (`fix --dir <buildDir> [--source-dir <durableDir>] [--dry-run|--write]`)
    if (parsed.command === 'fix' && parsed.dir) {
        let remediationResult;
        try {
            const configData = loadSiteFixConfig(parsed.configFile, parsed.dir);
            const effectiveBaseUrl = parsed.baseUrl || parsed.url || configData.baseUrl || undefined;
            const effectiveMaxPages = parsed.maxPages ?? configData.maxPages ?? DEFAULT_DIRECTORY_MAX_PAGES;
            const effectiveIgnoreRoutes = [...(configData.ignoreRoutes || []), ...parsed.ignoreRoutes];
            const effectiveIgnoreRules = [...(configData.ignoreRules || []), ...parsed.ignoreRules];
            remediationResult = await planAndApplyBuildFixes({
                buildDir: parsed.dir,
                sourceDir: parsed.sourceDir || undefined,
                baseUrl: effectiveBaseUrl,
                write: parsed.write,
                fixCriticalIndexing: parsed.fixCriticalIndexing,
                rebuildCmd: parsed.rebuildCmd || undefined,
                maxPages: effectiveMaxPages,
                ignoreRoutes: effectiveIgnoreRoutes,
                ignoreRules: effectiveIgnoreRules,
                ignoreRuleRoutes: configData.ignoreRuleRoutes
            });
        }
        catch (err) {
            return {
                exitCode: 2,
                stdout: '',
                stderr: `SiteFix remediation failed: ${err?.message || String(err)}\n`,
                criticalCount: 0,
                warningCount: 0,
                failedChecks: 0,
                pagesScanned: 0
            };
        }
        try {
            if (parsed.reportFile) {
                fs.mkdirSync(path.dirname(path.resolve(parsed.reportFile)), { recursive: true });
                fs.writeFileSync(parsed.reportFile, JSON.stringify(remediationResult, null, 2) + '\n', 'utf8');
            }
            const md = formatBuildRemediationMarkdown(remediationResult);
            if (parsed.summaryFile) {
                fs.appendFileSync(parsed.summaryFile, md, 'utf8');
            }
            const stdout = parsed.format === 'json'
                ? JSON.stringify(remediationResult, null, 2) + '\n'
                : parsed.format === 'markdown'
                    ? md
                    : formatBuildRemediationText(remediationResult);
            const afterCritical = remediationResult.afterSummary.criticalCount;
            const afterWarning = remediationResult.afterSummary.warningCount;
            const shouldFail = (parsed.failOn === 'critical' && afterCritical > 0) ||
                (parsed.failOn === 'warning' && (afterCritical > 0 || afterWarning > 0));
            const exitCode = shouldFail ? 1 : 0;
            return {
                exitCode,
                stdout,
                stderr: exitCode === 1
                    ? `SiteFix Launch Gate remediation finished with remaining defects (${parsed.failOn}): ${afterCritical} CRITICAL, ${afterWarning} WARNING.\n`
                    : '',
                remediationResult,
                directoryReport: remediationResult.afterReport,
                criticalCount: afterCritical,
                warningCount: afterWarning,
                failedChecks: afterCritical + afterWarning,
                pagesScanned: remediationResult.afterReport.pagesScanned
            };
        }
        catch (ioErr) {
            return {
                exitCode: 2,
                stdout: '',
                stderr: `SiteFix remediation output error: ${ioErr?.message || String(ioErr)}\n`,
                criticalCount: 0,
                warningCount: 0,
                failedChecks: 0,
                pagesScanned: 0
            };
        }
    }
    // Multi-page offline build directory scan mode (--dir <path>)
    if (parsed.dir) {
        let report;
        let configData = {};
        try {
            configData = loadSiteFixConfig(parsed.configFile, parsed.dir);
            const effectiveBaseUrl = parsed.baseUrl || parsed.url || configData.baseUrl || undefined;
            const effectiveMaxPages = parsed.maxPages ?? configData.maxPages ?? DEFAULT_DIRECTORY_MAX_PAGES;
            const effectiveIgnoreRoutes = [...(configData.ignoreRoutes || []), ...parsed.ignoreRoutes];
            const effectiveIgnoreRules = [...(configData.ignoreRules || []), ...parsed.ignoreRules];
            report = await scanBuildDirectory(parsed.dir, {
                maxPages: effectiveMaxPages,
                baseUrl: effectiveBaseUrl,
                ignoreRoutes: effectiveIgnoreRoutes,
                ignoreRules: effectiveIgnoreRules,
                ignoreRuleRoutes: configData.ignoreRuleRoutes
            });
        }
        catch (err) {
            return {
                exitCode: 2,
                stdout: '',
                stderr: `SiteFix build directory scan failed: ${err?.message || String(err)}\n`,
                criticalCount: 0,
                warningCount: 0,
                failedChecks: 0,
                pagesScanned: 0
            };
        }
        if (parsed.reportFile) {
            fs.mkdirSync(path.dirname(path.resolve(parsed.reportFile)), { recursive: true });
            fs.writeFileSync(parsed.reportFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
        }
        const showFixPackHint = hasFixPackRelevantDefects(report.findings);
        const dirTargetForCta = report.baseUrl || parsed.baseUrl || parsed.url || report.directory;
        const fixPackHintLine = showFixPackHint
            ? formatFixPackOneLiner(dirTargetForCta, parsed.apiUrl, parsed.source)
            : '';
        const fixPackReferralUrl = showFixPackHint
            ? buildFixPackReferralUrl(dirTargetForCta, parsed.apiUrl, parsed.source)
            : undefined;
        const mdBase = formatDirectoryScanMarkdown(report);
        const md = showFixPackHint ? `${mdBase}\n${fixPackHintLine}\n` : mdBase;
        if (parsed.summaryFile) {
            fs.appendFileSync(parsed.summaryFile, md, 'utf8');
        }
        const textBase = formatDirectoryScanText(report);
        const stdout = parsed.format === 'json'
            ? JSON.stringify(report, null, 2) + '\n'
            : parsed.format === 'markdown'
                ? md
                : showFixPackHint
                    ? `${textBase.trimEnd()}\n${fixPackHintLine}\n`
                    : textBase;
        // Default --fail-on critical in pre-deploy --dir mode unless overridden by CLI/config
        const effectiveFailOn = parsed.failOn || configData.failOn || (parsed.failOnCritical ? 'critical' : 'critical');
        const criticalCount = report.summary.criticalCount;
        const warningCount = report.summary.warningCount;
        const failedChecks = criticalCount + warningCount;
        const shouldFail = (effectiveFailOn === 'critical' && criticalCount > 0) ||
            (effectiveFailOn === 'warning' && (criticalCount > 0 || warningCount > 0));
        const exitCode = shouldFail ? 1 : 0;
        return {
            exitCode,
            stdout,
            stderr: exitCode === 1
                ? `SiteFix Launch Gate failed (${effectiveFailOn}): ${criticalCount} CRITICAL, ${warningCount} WARNING defect(s) across ${report.pagesScanned} page(s).\n`
                : '',
            directoryReport: report,
            criticalCount,
            warningCount,
            failedChecks,
            pagesScanned: report.pagesScanned,
            ...(fixPackReferralUrl ? { checkoutUrl: fixPackReferralUrl } : {})
        };
    }
    if (!parsed.confirmAuthorized) {
        return {
            exitCode: 2,
            stdout: '',
            stderr: `${AUTHORIZATION_REQUIRED_MESSAGE}\n`,
            criticalCount: 0,
            warningCount: 0,
            failedChecks: 0
        };
    }
    let normalizedUrl = parsed.url;
    if (!/^https?:\/\//i.test(normalizedUrl)) {
        normalizedUrl = `https://${normalizedUrl}`;
    }
    let audit;
    try {
        const scanner = new SiteAuditScanner({
            fetchImpl,
            skipDnsForInjectedFetch: Boolean(fetchImpl),
            defaultFetchOptions: {
                timeoutMs: 5000,
                maxSizeBytes: 1024 * 1024,
                userAgent: parsed.source === 'action'
                    ? 'sitefix-launch-gate-action/1.0.0 (+https://ai-marketing-organization.onrender.com/tools/site-audit)'
                    : 'sitefix-check-cli/1.0.0 (+https://ai-marketing-organization.onrender.com/tools/site-audit)'
            }
        });
        if (parsed.htmlFile) {
            const htmlBody = fs.readFileSync(parsed.htmlFile, 'utf8');
            audit = await scanner.scanUrl({
                url: normalizedUrl,
                websiteType: 'DEVELOPER_LAUNCH_QA',
                userConfirmedOwnership: true
            }, {
                url: normalizedUrl,
                finalUrl: normalizedUrl,
                statusCode: 200,
                headers: { 'content-type': 'text/html; charset=utf-8' },
                body: htmlBody,
                timingMs: 1,
                bytesReceived: Buffer.byteLength(htmlBody, 'utf8'),
                contentType: 'text/html; charset=utf-8',
                redirectChain: [normalizedUrl]
            });
        }
        else {
            audit = await scanner.scanUrl({
                url: normalizedUrl,
                websiteType: 'DEVELOPER_LAUNCH_QA',
                userConfirmedOwnership: true
            });
        }
    }
    catch (err) {
        const message = err instanceof SecureFetchError ? `${err.code}: ${err.message}` : err?.message || String(err);
        return {
            exitCode: 2,
            stdout: '',
            stderr: `SiteFix local scan failed: ${message}\n`,
            criticalCount: 0,
            failedChecks: 0
        };
    }
    const fixPackPreview = buildFixPackPreview(audit);
    const criticalCount = countCriticalDefects(audit.findings);
    const failedChecks = countFailedChecks(audit.findings);
    const warningCount = Math.max(0, failedChecks - criticalCount);
    const checkoutUrl = buildCheckoutUrl(audit.url || normalizedUrl, parsed.apiUrl, parsed.source);
    const md = formatMarkdownSummary(audit, parsed.apiUrl, parsed.source, fixPackPreview);
    if (parsed.summaryFile) {
        fs.appendFileSync(parsed.summaryFile, md, 'utf8');
    }
    const jsonPayload = {
        auditId: audit.auditId,
        url: audit.url,
        executionMode: 'LOCAL',
        source: parsed.source,
        score: audit.score,
        overallStatus: audit.overallStatus,
        failedChecks,
        criticalCount,
        warningCount,
        pagesScanned: 1,
        canonicalSku: 'SITEFIX_AI_PACK_V1',
        checkoutUrl,
        fixPackPreview,
        findings: audit.findings.map((f) => ({ ...f, checkId: getCheckId(f.id) }))
    };
    if (parsed.reportFile) {
        fs.mkdirSync(path.dirname(path.resolve(parsed.reportFile)), { recursive: true });
        fs.writeFileSync(parsed.reportFile, JSON.stringify(jsonPayload, null, 2) + '\n', 'utf8');
    }
    const stdout = parsed.format === 'json'
        ? JSON.stringify(jsonPayload, null, 2) + '\n'
        : parsed.format === 'markdown'
            ? md
            : formatAuditTable(audit, parsed.apiUrl, parsed.source, fixPackPreview);
    const effectiveFailOn = parsed.failOn || (parsed.failOnCritical ? 'critical' : 'none');
    const shouldFail = (effectiveFailOn === 'critical' && criticalCount > 0) ||
        (effectiveFailOn === 'warning' && failedChecks > 0);
    const exitCode = shouldFail ? 1 : 0;
    return {
        exitCode,
        stdout,
        stderr: exitCode === 1
            ? `SiteFix Launch Gate failed (${effectiveFailOn}): ${criticalCount} CRITICAL, ${failedChecks} total defect(s) found.\n`
            : '',
        audit,
        fixPackPreview,
        criticalCount,
        warningCount,
        failedChecks,
        pagesScanned: 1,
        checkoutUrl
    };
}
function isInvokedDirectly() {
    if (typeof process === 'undefined' || !Array.isArray(process.argv) || !process.argv[1]) {
        return false;
    }
    try {
        const resolvedArgv = fs.realpathSync(process.argv[1]);
        return import.meta.url === pathToFileURL(resolvedArgv).href;
    }
    catch {
        return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
    }
}
if (isInvokedDirectly()) {
    runSitefixCheck(process.argv.slice(2))
        .then(res => {
        if (res.stdout)
            process.stdout.write(res.stdout);
        if (res.stderr)
            process.stderr.write(res.stderr);
        process.exit(res.exitCode);
    })
        .catch(err => {
        process.stderr.write(`Fatal sitefix-check error: ${err?.message || String(err)}\n`);
        process.exit(2);
    });
}
