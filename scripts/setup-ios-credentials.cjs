#!/usr/bin/env node
'use strict';

/**
 * Create a distribution certificate and App Store profiles at Apple, then
 * assign them to the EAS production credentials. Prints serials and dates
 * only. Private keys, tokens and profile bytes stay off stdout.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ACCOUNT = 'paulb34200s-organization';
const PROJECT = 'partly-uD10-04g95LJwSJUcVRop';
const FULL_NAME = `@${ACCOUNT}/${PROJECT}`;
const BUNDLES = [
  { id: 'com.pepite-webagency.partly', parent: null },
  { id: 'com.pepite-webagency.partly.PartlyWidget', parent: 'com.pepite-webagency.partly' },
];

function redact(value) {
  return String(value)
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[redacted]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*){1,2}/g, '[redacted]')
    .replace(/[A-Za-z0-9+/]{80,}={0,2}/g, '[redacted]');
}

function fail(message) {
  console.error(redact(message));
  process.exit(1);
}

function required(name) {
  const value = process.env[name];
  if (!value) fail(`Secret ${name} is missing.`);
  return value;
}

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

function ascToken(keyId, issuerId, privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const encoded = `${b64url(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }))}.${b64url(JSON.stringify({
    iss: issuerId,
    iat: now,
    exp: now + 15 * 60,
    aud: 'appstoreconnect-v1',
  }))}`;
  const signature = crypto.sign('sha256', Buffer.from(encoded), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${encoded}.${b64url(signature)}`;
}

async function asc(token, method, pathname, body) {
  const response = await fetch(`https://api.appstoreconnect.apple.com${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = null; }
  }
  if (!response.ok) {
    const detail = json?.errors?.map((error) => error.detail || error.title).filter(Boolean).join('; ') || text.slice(0, 300);
    const error = new Error(`ASC ${method} ${pathname} HTTP ${response.status}: ${redact(detail)}`);
    error.status = response.status;
    error.detail = redact(detail);
    throw error;
  }
  return json;
}

async function graphql(expoToken, query, variables) {
  const response = await fetch('https://api.expo.dev/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${expoToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const json = await response.json();
  if (!response.ok || json.errors) {
    fail(`EAS GraphQL failed: ${redact(JSON.stringify(json.errors || json).slice(0, 800))}`);
  }
  return json.data;
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.status !== 0) fail(`${command} failed: ${redact(result.stderr || result.stdout || '')}`);
  return result.stdout;
}

function detectTeamType(payload) {
  const found = [];
  const walk = (value, key) => {
    if (!value || found.length > 20) return;
    if (typeof value === 'string' && /teamtype|entitytype|organization/i.test(key || '')) found.push(`${key}=${value}`);
    if (Array.isArray(value)) value.forEach((item) => walk(item, key));
    else if (typeof value === 'object') Object.entries(value).forEach(([child, inner]) => walk(inner, child));
  };
  walk(payload, '');
  const text = found.join(' ').toUpperCase();
  if (text.includes('INDIVIDUAL')) return { type: 'INDIVIDUAL', evidence: found.slice(0, 5).join('; ') || 'field' };
  if (text.includes('COMPANY') || text.includes('ORGANIZATION')) return { type: 'COMPANY_OR_ORGANIZATION', evidence: found.slice(0, 5).join('; ') };
  return null;
}

async function main() {
  const expoToken = required('EXPO_TOKEN');
  const keyId = required('ASC_KEY_ID');
  const issuerId = required('ASC_ISSUER_ID');
  const privateKey = required('ASC_API_KEY_P8');
  const teamId = required('APPLE_TEAM_ID');
  const token = ascToken(keyId, issuerId, privateKey);

  const bundleProbe = await asc(token, 'GET', '/v1/bundleIds?filter[identifier]=com.pepite-webagency.partly&limit=1');
  const userProbe = await asc(token, 'GET', '/v1/users?limit=20&fields[users]=roles').catch(() => null);
  const detected = detectTeamType(bundleProbe) || (userProbe && detectTeamType(userProbe));
  const teamType = detected?.type || 'INDIVIDUAL';
  console.log(`ASC team type: ${teamType}${detected ? ` (${detected.evidence})` : ' (ASC API has no team-type field; using the stated individual account)'}`);
  console.log(`ASC key ${keyId} authenticated. Bundle ids visible: ${(bundleProbe.data || []).length}.`);

  const certificates = await asc(token, 'GET', '/v1/certificates?filter[certificateType]=IOS_DISTRIBUTION&limit=20');
  const now = Date.now();
  const listed = (certificates.data || []).map((item) => ({
    id: item.id,
    expires: item.attributes?.expirationDate || null,
    expired: item.attributes?.expirationDate ? Date.parse(item.attributes.expirationDate) < now : false,
  }));
  console.log(`Apple distribution certificates: ${listed.length} (${listed.filter((item) => item.expired).length} expired).`);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-cred-'));
  const keyPath = path.join(dir, 'dist.key');
  const csrPath = path.join(dir, 'dist.csr');
  const derPath = path.join(dir, 'dist.cer');
  const pemPath = path.join(dir, 'dist.pem');
  const p12Path = path.join(dir, 'dist.p12');
  const password = crypto.randomBytes(24).toString('base64url');
  run('openssl', ['genrsa', '-out', keyPath, '2048']);
  run('openssl', ['req', '-new', '-key', keyPath, '-subj', '/CN=iOS Distribution/O=Paul Brousses', '-out', csrPath]);
  const csr = fs.readFileSync(csrPath, 'utf8');

  async function createCertificate() {
    return asc(token, 'POST', '/v1/certificates', {
      data: {
        type: 'certificates',
        attributes: { certificateType: 'IOS_DISTRIBUTION', csrContent: csr },
      },
    });
  }

  let created;
  try {
    created = await createCertificate();
  } catch (error) {
    const limit = error.status === 409 || /limit|maximum|already have|too many/i.test(error.detail || '');
    if (!limit) throw error;
    const expired = listed.filter((item) => item.expired);
    if (expired.length === 0) {
      fail(`Apple refused a new distribution certificate and none of the ${listed.length} existing certificates are expired. No certificate was revoked.`);
    }
    for (const item of expired) {
      await asc(token, 'DELETE', `/v1/certificates/${item.id}`);
      console.log(`Revoked expired Apple certificate ${item.id} (expired ${item.expires}).`);
    }
    created = await createCertificate();
  }

  const certB64 = created.data?.attributes?.certificateContent;
  if (!certB64) fail('Apple did not return a certificate.');
  fs.writeFileSync(derPath, Buffer.from(certB64, 'base64'));
  run('openssl', ['x509', '-inform', 'DER', '-in', derPath, '-out', pemPath]);
  const serial = run('openssl', ['x509', '-inform', 'PEM', '-in', pemPath, '-noout', '-serial']).trim().replace(/^serial=/i, '');
  const dates = run('openssl', ['x509', '-inform', 'PEM', '-in', pemPath, '-noout', '-dates']);
  const pkcsHelp = spawnSync('openssl', ['pkcs12', '-help'], { encoding: 'utf8' });
  const legacy = `${pkcsHelp.stdout || ''}${pkcsHelp.stderr || ''}`.includes('-legacy');
  const exportArgs = ['pkcs12', '-export', '-inkey', keyPath, '-in', pemPath, '-out', p12Path, '-passout', `pass:${password}`];
  if (legacy) exportArgs.splice(2, 0, '-legacy');
  run('openssl', exportArgs);
  console.log(`New Apple distribution certificate serial ${serial}`);
  console.log(dates.trim());

  const account = await graphql(expoToken, `query($name: String!) {
    account { byName(accountName: $name) { id name } }
  }`, { name: ACCOUNT });
  const accountId = account.account.byName.id;

  let appleTeam = await graphql(expoToken, `query($accountId: ID!, $identifier: String!) {
    appleTeam { byAppleTeamIdentifier(accountId: $accountId, identifier: $identifier) { id appleTeamIdentifier appleTeamName } }
  }`, { accountId, identifier: teamId });
  let team = appleTeam.appleTeam.byAppleTeamIdentifier;
  if (!team) {
    const made = await graphql(expoToken, `mutation($input: AppleTeamInput!, $accountId: ID!) {
      appleTeam { createAppleTeam(appleTeamInput: $input, accountId: $accountId) { id appleTeamIdentifier appleTeamName } }
    }`, { input: { appleTeamIdentifier: teamId, appleTeamName: 'Paul Brousses' }, accountId });
    team = made.appleTeam.createAppleTeam;
  }

  const p12 = fs.readFileSync(p12Path).toString('base64');
  const privatePem = fs.readFileSync(keyPath, 'utf8');
  const stored = await graphql(expoToken, `mutation($input: AppleDistributionCertificateInput!, $accountId: ID!) {
    appleDistributionCertificate {
      createAppleDistributionCertificate(appleDistributionCertificateInput: $input, accountId: $accountId) {
        id serialNumber validityNotBefore validityNotAfter developerPortalIdentifier
      }
    }
  }`, {
    accountId,
    input: {
      certP12: p12,
      certPassword: password,
      certPrivateSigningKey: privatePem,
      developerPortalIdentifier: created.data.id,
      appleTeamId: team.id,
    },
  });
  const easCert = stored.appleDistributionCertificate.createAppleDistributionCertificate;
  console.log(`EAS certificate ${easCert.id} serial ${easCert.serialNumber} valid ${easCert.validityNotBefore} -> ${easCert.validityNotAfter}`);

  async function easBundle(bundleIdentifier) {
    const found = await graphql(expoToken, `query($accountName: String!, $bundleIdentifier: String!) {
      account { byName(accountName: $accountName) { id appleAppIdentifiers(bundleIdentifier: $bundleIdentifier) { id } } }
    }`, { accountName: ACCOUNT, bundleIdentifier });
    const existing = found.account.byName.appleAppIdentifiers?.[0];
    if (existing) return existing.id;
    const parentId = BUNDLES.find((item) => item.id === bundleIdentifier)?.parent;
    const parent = parentId ? await easBundle(parentId) : null;
    const input = { bundleIdentifier, appleTeamId: team.id };
    if (parent) input.parentAppleAppId = parent;
    const made = await graphql(expoToken, `mutation($input: AppleAppIdentifierInput!, $accountId: ID!) {
      appleAppIdentifier { createAppleAppIdentifier(appleAppIdentifierInput: $input, accountId: $accountId) { id } }
    }`, { accountId, input });
    return made.appleAppIdentifier.createAppleAppIdentifier.id;
  }

  async function appleBundle(identifier) {
    const json = await asc(token, 'GET', `/v1/bundleIds?filter[identifier]=${encodeURIComponent(identifier)}&limit=1`);
    const row = (json.data || [])[0];
    if (!row) fail(`Bundle id ${identifier} is not registered at Apple.`);
    return row.id;
  }

  for (const bundle of BUNDLES) {
    const appleBundleId = await appleBundle(bundle.id);
    const profile = await asc(token, 'POST', '/v1/profiles', {
      data: {
        type: 'profiles',
        attributes: { name: `${bundle.id} App Store ${serial.slice(0, 8)}`, profileType: 'IOS_APP_STORE' },
        relationships: {
          bundleId: { data: { type: 'bundleIds', id: appleBundleId } },
          certificates: { data: [{ type: 'certificates', id: created.data.id }] },
        },
      },
    });
    const profileB64 = profile.data?.attributes?.profileContent;
    if (!profileB64) fail(`Apple did not return a profile for ${bundle.id}.`);
    const easBundleId = await easBundle(bundle.id);
    const uploaded = await graphql(expoToken, `mutation($input: AppleProvisioningProfileInput!, $accountId: ID!, $appleAppIdentifierId: ID!) {
      appleProvisioningProfile {
        createAppleProvisioningProfile(appleProvisioningProfileInput: $input, accountId: $accountId, appleAppIdentifierId: $appleAppIdentifierId) {
          id expiration status developerPortalIdentifier
        }
      }
    }`, {
      accountId,
      appleAppIdentifierId: easBundleId,
      input: { appleProvisioningProfile: profileB64, developerPortalIdentifier: profile.data.id },
    });
    const easProfile = uploaded.appleProvisioningProfile.createAppleProvisioningProfile;
    const credentials = await graphql(expoToken, `query($fullName: String!, $appleAppIdentifierId: String!) {
      app { byFullName(fullName: $fullName) {
        iosAppCredentials(filter: { appleAppIdentifierId: $appleAppIdentifierId }) {
          id
          iosAppBuildCredentialsList { id iosDistributionType }
        }
      } }
    }`, { fullName: FULL_NAME, appleAppIdentifierId: easBundleId });
    let appCredentials = credentials.app.byFullName.iosAppCredentials?.[0];
    if (!appCredentials) {
      const app = await graphql(expoToken, `query($fullName: String!) { app { byFullName(fullName: $fullName) { id } } }`, { fullName: FULL_NAME });
      const createdCredentials = await graphql(expoToken, `mutation($input: IosAppCredentialsInput!, $appId: ID!, $appleAppIdentifierId: ID!) {
        iosAppCredentials { createIosAppCredentials(iosAppCredentialsInput: $input, appId: $appId, appleAppIdentifierId: $appleAppIdentifierId) { id } }
      }`, { input: { appleTeamId: team.id }, appId: app.app.byFullName.id, appleAppIdentifierId: easBundleId });
      appCredentials = { id: createdCredentials.iosAppCredentials.createIosAppCredentials.id, iosAppBuildCredentialsList: [] };
    }
    let buildCredentials = (appCredentials.iosAppBuildCredentialsList || []).find((item) => item.iosDistributionType === 'APP_STORE');
    if (!buildCredentials) {
      const createdBuild = await graphql(expoToken, `mutation($input: IosAppBuildCredentialsInput!, $iosAppCredentialsId: ID!) {
        iosAppBuildCredentials { createIosAppBuildCredentials(iosAppBuildCredentialsInput: $input, iosAppCredentialsId: $iosAppCredentialsId) { id iosDistributionType } }
      }`, {
        iosAppCredentialsId: appCredentials.id,
        input: { iosDistributionType: 'APP_STORE', distributionCertificateId: easCert.id, provisioningProfileId: easProfile.id },
      });
      buildCredentials = createdBuild.iosAppBuildCredentials.createIosAppBuildCredentials;
    } else {
      await graphql(expoToken, `mutation($id: ID!, $certificateId: ID!) {
        iosAppBuildCredentials { setDistributionCertificate(id: $id, distributionCertificateId: $certificateId) { id } }
      }`, { id: buildCredentials.id, certificateId: easCert.id });
      await graphql(expoToken, `mutation($id: ID!, $profileId: ID!) {
        iosAppBuildCredentials { setProvisioningProfile(id: $id, provisioningProfileId: $profileId) { id } }
      }`, { id: buildCredentials.id, profileId: easProfile.id });
    }
    console.log(`Profile ${bundle.id} expires ${easProfile.expiration} status ${easProfile.status || 'assigned'}`);
  }

  const check = await graphql(expoToken, `query($fullName: String!) {
    app { byFullName(fullName: $fullName) {
      iosAppCredentials {
        appleAppIdentifier { bundleIdentifier }
        iosAppBuildCredentialsList {
          iosDistributionType
          distributionCertificate { serialNumber validityNotBefore validityNotAfter }
          provisioningProfile { expiration status }
        }
      }
    } }
  }`, { fullName: FULL_NAME });
  const rows = [];
  for (const item of check.app.byFullName.iosAppCredentials || []) {
    for (const build of item.iosAppBuildCredentialsList || []) {
      if (build.iosDistributionType !== 'APP_STORE') continue;
      rows.push({
        bundle: item.appleAppIdentifier?.bundleIdentifier,
        serial: build.distributionCertificate?.serialNumber,
        certificateExpires: build.distributionCertificate?.validityNotAfter,
        profileExpires: build.provisioningProfile?.expiration,
        profileStatus: build.provisioningProfile?.status || null,
      });
    }
  }
  console.log(JSON.stringify({ teamType, rows }, null, 2));
  const wanted = new Set(BUNDLES.map((item) => item.id));
  const ok = rows.filter((row) => wanted.has(row.bundle) && row.serial && Date.parse(row.certificateExpires) > now && Date.parse(row.profileExpires) > now);
  if (ok.length < BUNDLES.length) fail('EAS does not yet show a valid production certificate and profile for both bundle ids.');
  fs.rmSync(dir, { recursive: true, force: true });
}

main().catch((error) => fail(error && error.stack ? error.message : error));
