import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { listWorkspacePackages } from '../pack-guard-lib.mjs';

/**
 * The dependency versions pnpm-lock.yaml resolves sit outside the vulnerable ranges of the advisories that the
 * `overrides` in pnpm-workspace.yaml and the packs' own ranges patch, and each pack's published range for a patched
 * dependency starts at a patched release.
 *
 * Each row of PATCHED_ADVISORIES is an advisory's package, its GHSA id and its vulnerable ranges as the GitHub Advisory
 * Database states them (https://github.com/advisories). A lockfile change that resolves a vulnerable version again (a
 * new dependency, a dropped override, a parent that pins an old release) fails here with the package, the version and
 * the advisory. Advisories with no patched release, or whose fix needs a major that a parent refuses, have no row; the
 * security section of CONTRIBUTING.md lists them.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LOCKFILE = fs.readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');

/** @type {ReadonlyArray<readonly [string, string, readonly string[]]>} [package, advisory, vulnerable ranges] */
const PATCHED_ADVISORIES = [
  ['@humanfs/node', 'GHSA-p498-v437-472g', ['< 0.16.8']],
  ['@protobufjs/utf8', 'GHSA-q6x5-8v7m-xcrf', ['<= 1.1.0']],
  ['@sigstore/core', 'GHSA-jfc7-64v2-mr8c', ['<= 3.2.0']],
  ['@vitest/mocker', 'GHSA-82fw-gwwq-j7x9', ['>= 2.1.0, < 4.1.11', '>= 5.0.0-beta.1, < 5.0.0-rc.2']],
  ['@vitest/mocker', 'GHSA-qxg6-89mg-rqv8', ['>= 2.1.0-beta.7, < 4.1.12', '>= 5.0.0-beta.1, < 5.0.3']],
  ['adm-zip', 'GHSA-7q85-xj36-vmfc', ['< 0.6.1']],
  ['adm-zip', 'GHSA-8238-w5pm-2374', ['<= 0.6.0']],
  ['adm-zip', 'GHSA-c6fg-446q-cg94', ['<= 0.6.0']],
  ['adm-zip', 'GHSA-j5f4-cc29-5x44', ['<= 0.6.0']],
  ['adm-zip', 'GHSA-p634-w6r4-rjp2', ['<= 0.6.0']],
  ['adm-zip', 'GHSA-rcw4-f5rp-g42v', ['<= 0.6.0']],
  ['adm-zip', 'GHSA-vwc7-r8mq-g2x9', ['>= 0.5.9, <= 0.6.0']],
  ['adm-zip', 'GHSA-xcpc-8h2w-3j85', ['< 0.6.0']],
  ['axios', 'GHSA-35jp-ww65-95wh', ['>= 1.0.0, < 1.16.0']],
  ['axios', 'GHSA-3g43-6gmg-66jw', ['>= 1.0.0, < 1.15.2', '>= 0.19.0, < 0.31.1']],
  ['axios', 'GHSA-3p68-rc4w-qgx5', ['>= 1.0.0, < 1.15.0', '< 0.31.0']],
  ['axios', 'GHSA-3pq3-5fj3-cg6v', ['>= 1.13.0, < 1.20.0']],
  ['axios', 'GHSA-3w6x-2g7m-8v23', ['>= 1.0.0, < 1.15.2']],
  ['axios', 'GHSA-42h9-826w-cgv3', ['>= 0.28.0, < 0.33.0', '>= 1.0.0, < 1.18.0']],
  ['axios', 'GHSA-43fc-jf86-j433', ['>= 1.0.0, <= 1.13.4', '<= 0.30.2']],
  ['axios', 'GHSA-445q-vr5w-6q77', ['>= 1.0.0, < 1.15.1']],
  ['axios', 'GHSA-4hqw-qxg8-jxx2', ['>= 1.12.0, < 1.20.0']],
  ['axios', 'GHSA-542g-h47m-68v8', ['>= 1.13.0, < 1.20.0']],
  ['axios', 'GHSA-5c9x-8gcm-mpgx', ['>= 1.0.0, < 1.15.1', '<= 0.31.0']],
  ['axios', 'GHSA-62hf-57xw-28j9', ['>= 1.0.0, < 1.15.1', '<= 0.31.0']],
  ['axios', 'GHSA-6chq-wfr3-2hj9', ['>= 1.0.0, < 1.15.1', '<= 0.31.0']],
  ['axios', 'GHSA-777c-7fjr-54vf', ['>= 1.7.0, < 1.16.0']],
  ['axios', 'GHSA-7q8q-rj6j-mhjq', ['>= 0.8.0, < 0.33.0', '>= 1.0.0, < 1.18.0']],
  ['axios', 'GHSA-898c-q2cr-xwhg', ['>= 1.0.0, < 1.16.0', '<= 0.31.1']],
  ['axios', 'GHSA-9fr6-4gfg-395g', ['>= 0.27.2, < 0.34.0', '>= 1.0.0, < 1.20.0']],
  ['axios', 'GHSA-fvcv-3m26-pcqx', ['>= 1.0.0, < 1.15.0', '< 0.31.0']],
  ['axios', 'GHSA-hfxv-24rg-xrqf', ['>= 1.0.0, < 1.16.0', '<= 0.31.1']],
  ['axios', 'GHSA-j5f8-grm9-p9fc', ['>= 1.0.0, < 1.16.0', '<= 0.31.1']],
  ['axios', 'GHSA-j8rh-479h-cp32', ['>= 1.0.0, < 1.20.0']],
  ['axios', 'GHSA-jqh4-m9w3-8hp9', ['>= 1.7.0, < 1.18.0']],
  ['axios', 'GHSA-m7pr-hjqh-92cm', ['>= 1.0.0, < 1.15.1', '<= 0.31.0']],
  ['axios', 'GHSA-mmx7-hfxf-jppx', ['>= 1.0.0, < 1.18.0', '< 0.33.0']],
  ['axios', 'GHSA-mwf2-3pr3-8698', ['>= 1.13.0, < 1.18.0']],
  ['axios', 'GHSA-p92q-9vqr-4j8v', ['>= 1.0.0, < 1.16.0', '<= 0.31.1']],
  ['axios', 'GHSA-pf86-5x62-jrwf', ['>= 1.0.0, < 1.15.1', '<= 0.31.0']],
  ['axios', 'GHSA-pmv8-rq9r-6j72', ['>= 0.28.0, < 0.33.0', '>= 1.0.0, < 1.18.0']],
  ['axios', 'GHSA-pmwg-cvhr-8vh7', ['>= 1.0.0, < 1.15.1', '<= 0.31.0']],
  ['axios', 'GHSA-q8qp-cvcw-x6jj', ['>= 1.0.0, < 1.15.2']],
  ['axios', 'GHSA-vf2m-468p-8v99', ['>= 1.0.0, < 1.15.1', '<= 0.31.0']],
  ['axios', 'GHSA-vh66-26gq-q6x8', ['>= 1.7.0, < 1.20.0']],
  ['axios', 'GHSA-w9j2-pvgh-6h63', ['>= 1.0.0, < 1.15.1', '<= 0.31.0']],
  ['axios', 'GHSA-xhjh-pmcv-23jw', ['>= 1.0.0, < 1.15.1', '<= 0.31.0']],
  ['axios', 'GHSA-xx6v-rp6x-q39c', ['>= 1.0.0, < 1.15.1', '<= 0.31.0']],
  ['bn.js', 'GHSA-378v-28hj-76wf', ['< 4.12.3', '>= 5.0.0, < 5.2.3']],
  ['body-parser', 'GHSA-27r3-jxmh-p828', ['>= 2.0.0, < 2.4.0', '< 1.20.9']],
  ['body-parser', 'GHSA-v422-hmwv-36x6', ['< 1.20.6', '>= 2.0.0, < 2.3.0']],
  ['cross-spawn', 'GHSA-ghv9-86vm-4v8m', ['>= 7.0.0, < 7.1.0', '< 6.0.7']],
  ['cross-spawn', 'GHSA-m6qr-m48x-3xhh', ['>= 7.0.4, < 7.1.0']],
  ['cross-spawn', 'GHSA-w3gc-668g-rf8f', ['>= 7.0.0, < 7.1.1']],
  ['fast-xml-parser', 'GHSA-7cfw-w2rf-f3jc', ['<= 5.12.0']],
  ['file-type', 'GHSA-5v7r-6r5c-r473', ['>= 13.0.0, < 21.3.1']],
  ['flatted', 'GHSA-25h7-pfq9-p65f', ['< 3.4.0']],
  ['flatted', 'GHSA-rf6f-7fwh-wjgh', ['<= 3.4.1']],
  ['form-data', 'GHSA-fjxv-7rqg-78g4', ['< 2.5.4', '>= 3.0.0, < 3.0.4', '>= 4.0.0, < 4.0.4']],
  ['form-data', 'GHSA-hmw2-7cc7-3qxx', ['< 2.5.6', '>= 3.0.0, < 3.0.5', '>= 4.0.0, < 4.0.6']],
  ['glob', 'GHSA-3g3m-2fjr-6pw4', ['>= 14.0.0, <= 14.0.1', '>= 9.0.0, < 13.0.7']],
  ['glob', 'GHSA-hp5p-9wvv-f553', ['>= 14.0.6, < 14.0.8', '>= 15.0.0, < 15.0.1']],
  ['glob', 'GHSA-qxr8-q827-836c', ['>= 13.0.5, <= 14.0.5']],
  ['http-cache-semantics', 'GHSA-f27v-pv5m-c5g6', ['< 4.3.0']],
  ['image-size', 'GHSA-5p2g-fcmc-qvqq', ['>= 1.2.0, <= 2.0.2']],
  ['image-size', 'GHSA-w3rx-r6r6-pgpr', ['>= 0.6.3, <= 2.0.2']],
  ['joi', 'GHSA-4528-x5fx-h6hg', ['>= 17.1.1, < 17.13.9', '>= 18.0.0, < 18.3.1']],
  ['joi', 'GHSA-6h2x-m376-mqjq', ['>= 17.2.0, < 17.13.7', '>= 18.0.0, < 18.2.6']],
  ['joi', 'GHSA-6w3j-5fw6-r9vr', ['>= 17.2.0, < 17.13.6', '>= 18.0.0, < 18.2.5']],
  ['joi', 'GHSA-gg4h-3hg2-grpc', ['>= 16.0.0, < 17.13.5', '>= 18.0.0, < 18.2.4']],
  ['joi', 'GHSA-q7cg-457f-vx79', ['>= 18.0.0, < 18.2.1', '< 17.13.4']],
  ['joi', 'GHSA-wr44-6hxh-3jwq', ['< 17.13.8', '>= 18.0.0, < 18.2.9']],
  ['js-yaml', 'GHSA-2xrw-5p2q-h55j', ['>= 3.0.0, < 3.15.3', '>= 4.0.0, < 4.3.3']],
  ['lodash', 'GHSA-f23m-r3pf-42rh', ['= 4.17.23']],
  ['lodash', 'GHSA-r5fr-rjxr-66jc', ['>= 4.0.0, <= 4.17.23']],
  ['markdown-it', 'GHSA-gfr2-rv44-r23c', ['>= 14.1.0, < 14.3.3', '>= 15.0.0, < 15.0.3']],
  ['markdown-it', 'GHSA-vfgh-jcmw-g37q', ['< 14.3.3', '>= 15.0.0, < 15.0.3']],
  ['minimatch', 'GHSA-23c5-xmqv-rm74', ['>= 10.0.0, < 10.2.3', '>= 9.0.0, < 9.0.7', '>= 8.0.0, < 8.0.6', '>= 7.0.0, < 7.4.8', '>= 6.0.0, < 6.2.2', '>= 5.0.0, < 5.1.8', '>= 4.0.0, < 4.2.5', '< 3.1.4']],
  ['minimatch', 'GHSA-3ppc-4f35-3m26', ['>= 10.0.0, < 10.2.1', '>= 9.0.0, < 9.0.6', '>= 8.0.0, < 8.0.5', '>= 7.0.0, < 7.4.7', '>= 6.0.0, < 6.2.1', '>= 5.0.0, < 5.1.7', '>= 4.0.0, < 4.2.4', '< 3.1.3']],
  ['minimatch', 'GHSA-7r86-cg39-jmmj', ['>= 10.0.0, < 10.2.3', '>= 9.0.0, < 9.0.7', '>= 8.0.0, < 8.0.6', '>= 7.0.0, < 7.4.8', '>= 6.0.0, < 6.2.2', '>= 5.0.0, < 5.1.8', '>= 4.0.0, < 4.2.5', '< 3.1.3']],
  ['minimatch', 'GHSA-p9q2-3w37-w9wr', ['>= 11.0.0, < 11.0.25']],
  ['moment', 'GHSA-4p3w-j4w9-5jqw', ['>= 2.29.2, < 2.31.0']],
  ['mongodb', 'GHSA-77w5-j825-v4qm', ['>= 6.11.0, < 6.22.0', '>= 7.0.0, < 7.8.0']],
  ['morgan', 'GHSA-4vj7-5mj6-jm8m', ['>= 1.2.0, <= 1.10.1']],
  ['morgan', 'GHSA-9f6g-j8ch-79g4', ['< 1.12.1']],
  ['morgan', 'GHSA-jxfw-x594-9x9m', ['< 1.12.0']],
  ['mongoose', 'GHSA-25v4-hrwm-qj9f', ['>= 8.0.0, < 8.24.10']],
  ['mongoose', 'GHSA-5cx5-32j5-vrmm', ['>= 6.0.0-0, < 6.13.15', '>= 7.0.0-0, < 7.8.17', '>= 8.0.0-0, < 8.24.14', '>= 9.0.0-0, < 9.13.5']],
  ['mongoose', 'GHSA-xfcm-rmv3-crmq', ['>= 8.5.0, < 8.24.10']],
  ['music-metadata', 'GHSA-53v6-4h7p-p4gj', ['< 11.16.0']],
  ['music-metadata', 'GHSA-5gfj-9q3v-qfp3', ['< 11.16.0']],
  ['music-metadata', 'GHSA-8j4c-6x6g-rq3j', ['<= 11.14.0']],
  ['music-metadata', 'GHSA-f94x-6692-553q', ['< 11.16.0']],
  ['music-metadata', 'GHSA-jjpr-9cvf-cq55', ['< 11.16.0']],
  ['music-metadata', 'GHSA-v6c2-xwv6-8xf7', ['<= 11.12.1']],
  ['nanoid', 'GHSA-28wg-ghj8-5hjv', ['< 3.3.16', '>= 4.0.0, < 5.1.16']],
  ['nanoid', 'GHSA-2v37-7h3g-55p8', ['>= 4.0.0, < 5.1.6', '< 3.3.18']],
  ['nanoid', 'GHSA-xwg4-73v4-xw9w', ['< 3.3.12', '>= 4.0.0, < 5.1.11']],
  ['nodemailer', 'GHSA-85x2-q946-cp5h', ['>= 3.0.0, < 10.1.4']],
  ['nodemailer', 'GHSA-8c8m-p3m8-cjg8', ['>= 3.0.0, < 10.1.4']],
  ['nodemailer', 'GHSA-m943-m63m-w62w', ['>= 3.0.0, < 10.1.4']],
  ['path-to-regexp', 'GHSA-27v5-c462-wpq7', ['>= 8.0.0, < 8.4.0']],
  ['path-to-regexp', 'GHSA-37ch-88jc-xwx2', ['< 0.1.13']],
  ['path-to-regexp', 'GHSA-j3q9-mxjg-w52f', ['>= 8.0.0, < 8.4.0']],
  ['postcss', 'GHSA-6g55-p6wh-862q', ['<= 8.5.11']],
  ['postcss', 'GHSA-fxqj-rqcc-2cmp', ['<= 8.5.22']],
  ['postcss', 'GHSA-qx2v-qp2m-jg93', ['< 8.5.10']],
  ['postcss', 'GHSA-r28c-9q8g-f849', ['<= 8.5.17']],
  ['protobufjs', 'GHSA-2pr8-phx7-x9h3', ['<= 7.5.5', '>= 8.0.0, <= 8.0.1']],
  ['protobufjs', 'GHSA-66ff-xgx4-vchm', ['<= 7.5.5', '>= 8.0.0, <= 8.0.1']],
  ['protobufjs', 'GHSA-685m-2w69-288q', ['<= 7.5.5', '>= 8.0.0, <= 8.0.1']],
  ['protobufjs', 'GHSA-75px-5xx7-5xc7', ['<= 7.5.5', '>= 8.0.0, <= 8.0.1']],
  ['protobufjs', 'GHSA-f38q-mgvj-vph7', ['<= 7.6.2', '>= 8.0.0, <= 8.5.0']],
  ['protobufjs', 'GHSA-fx83-v9x8-x52w', ['<= 7.5.5', '>= 8.0.0, <= 8.0.1']],
  ['protobufjs', 'GHSA-j3f2-48v5-ccww', ['>= 7.5.0, <= 7.6.4', '>= 8.0.0, <= 8.6.5']],
  ['protobufjs', 'GHSA-jggg-4jg4-v7c6', ['<= 7.5.7', '>= 8.0.0, < 8.2.0']],
  ['protobufjs', 'GHSA-jvwf-75h9-cwgg', ['<= 7.5.5', '>= 8.0.0, <= 8.0.1']],
  ['protobufjs', 'GHSA-q6x5-8v7m-xcrf', ['<= 7.5.5', '>= 8.0.0, <= 8.0.1']],
  ['protobufjs', 'GHSA-wcpc-wj8m-hjx6', ['<= 7.6.0', '>= 8.0.0, <= 8.4.0']],
  ['protobufjs', 'GHSA-xq3m-2v4x-88gg', ['>= 8.0.0, < 8.0.1', '>= 7.0.0, < 7.5.5', '< 6.11.6']],
  ['proxy-addr', 'GHSA-jqcg-44mw-7w3h', ['>= 1.1.0, < 2.0.8']],
  ['qs', 'GHSA-4mjr-xmp4-gh2g', ['>= 2.2.5, < 6.16.0']],
  ['qs', 'GHSA-6pq8-jhm2-2vcw', ['>= 6.7.0, <= 6.16.0']],
  ['qs', 'GHSA-6rw7-vpxm-498p', ['< 6.14.1']],
  ['qs', 'GHSA-q8mj-m7cp-5q26', ['>= 6.11.1, <= 6.15.1']],
  ['qs', 'GHSA-w7fw-mjwx-w883', ['>= 6.7.0, <= 6.14.1']],
  ['qs', 'GHSA-x5fp-wj9c-mxmx', ['>= 6.14.2, <= 6.15.3']],
  ['sanitize-html', 'GHSA-cv27-6wvh-8x7j', ['< 2.18.0']],
  ['sanitize-html', 'GHSA-g8qq-57p8-ggw5', ['>= 1.9.0, <= 2.17.6']],
  ['sanitize-html', 'GHSA-jxwj-j7wr-gfrw', ['<= 2.17.5']],
  ['sanitize-html', 'GHSA-vccv-cmxp-4j9h', ['>= 1.18.0, <= 2.17.4']],
  ['sanitize-html', 'GHSA-x3q4-9hxx-gx8m', ['< 2.18.0']],
  ['semver', 'GHSA-rfgr-cjwv-66j6', ['< 5.7.3', '>= 6.0.0, < 6.3.2', '>= 7.0.0, < 7.8.6']],
  ['sharp', 'GHSA-f88m-g3jw-g9cj', ['< 0.35.0']],
  ['sharp', 'GHSA-rgj7-g3m4-5g8c', ['< 0.35.4']],
  ['sharp', 'GHSA-wq5f-xc86-pv6w', ['< 0.35.5']],
  ['sigstore', 'GHSA-52v5-jr5w-gjxr', ['<= 4.1.0']],
  ['tar', 'GHSA-23hp-3jrh-7fpw', ['<= 7.5.18']],
  ['tar', 'GHSA-34x7-hfp2-rc4v', ['< 7.5.7']],
  ['tar', 'GHSA-5vw7-xqq4-x9hg', ['>= 7.0.0, < 8.1.4']],
  ['tar', 'GHSA-7c32-79xj-j3jp', ['< 8.0.2']],
  ['tar', 'GHSA-83g3-92jg-28cx', ['< 7.5.8']],
  ['tar', 'GHSA-8qq5-rm4j-mr97', ['<= 7.5.2']],
  ['tar', 'GHSA-8x88-c5mf-7j5w', ['<= 7.5.17']],
  ['tar', 'GHSA-9ppj-qmqm-q256', ['<= 7.5.10']],
  ['tar', 'GHSA-gvwx-54wh-qm9j', ['<= 7.5.16']],
  ['tar', 'GHSA-ph3c-p786-j4rp', ['>= 7.0.0, < 7.5.24']],
  ['tar', 'GHSA-qffp-2rhf-9h96', ['<= 7.5.9']],
  ['tar', 'GHSA-r292-9mhp-454m', ['<= 7.5.20']],
  ['tar', 'GHSA-r6q2-hw4h-h46w', ['<= 7.5.3']],
  ['tar', 'GHSA-vmf3-w455-68vh', ['<= 7.5.15']],
  ['tar', 'GHSA-w8wr-v893-vjvp', ['<= 7.5.17']],
  ['tinypool', 'GHSA-5gmw-xhrv-c9v3', ['<= 2.1.0']],
  ['tinypool', 'GHSA-85c8-ppgw-ccpr', ['< 2.1.2']],
  ['tmp', 'GHSA-ph9p-34f9-6g65', ['< 0.2.6']],
  ['tough-cookie', 'GHSA-72xf-g2v4-qvf3', ['< 4.1.3']],
  ['undici', 'GHSA-2gqq-gqf2-x968', ['>= 7.1.0, < 7.29.1', '>= 8.0.0, < 8.10.2']],
  ['undici', 'GHSA-2jfj-6hjv-fm6j', ['>= 7.0.0, < 7.29.1', '>= 8.0.0, < 8.10.2']],
  ['undici', 'GHSA-2m5v-pch6-74hx', ['>= 4.0.0, < 6.29.1', '>= 7.0.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  ['undici', 'GHSA-2mjp-6q6p-2qxm', ['< 6.24.0', '>= 7.0.0, < 7.24.0']],
  ['undici', 'GHSA-35p6-xmwp-9g52', ['< 6.27.0', '>= 7.0.0, < 7.28.0', '>= 8.0.0, < 8.5.0']],
  ['undici', 'GHSA-3xpg-4rpp-hhhm', ['>= 7.15.0, < 7.29.1', '>= 8.0.0, < 8.10.2']],
  ['undici', 'GHSA-4992-7rv2-5pvq', ['< 6.24.0', '>= 7.0.0, < 7.24.0']],
  ['undici', 'GHSA-4cwx-7wf7-3272', ['>= 7.0.0, < 7.29.0', '>= 8.0.0, < 8.9.0']],
  ['undici', 'GHSA-4qv8-2p9j-2685', ['>= 6.5.0, < 6.29.1', '>= 7.0.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  ['undici', 'GHSA-4w7w-5xrc-9h26', ['>= 7.0.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  ['undici', 'GHSA-55wc-3pg8-jfw6', ['>= 7.15.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  ['undici', 'GHSA-8436-99hf-9mmv', ['>= 7.0.0, < 7.29.1', '>= 8.0.0, < 8.10.2']],
  ['undici', 'GHSA-8xcm-r25x-g524', ['< 6.28.0', '>= 7.0.0, < 7.29.0', '>= 8.0.0, < 8.9.0']],
  ['undici', 'GHSA-9fm3-97px-rjf6', ['>= 5.15.0, < 6.29.1', '>= 7.0.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  ['undici', 'GHSA-f269-vfmq-vjvj', ['>= 6.0.0, < 6.24.0', '>= 7.0.0, < 7.24.0']],
  ['undici', 'GHSA-f72v-6w45-q472', ['>= 7.15.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  ['undici', 'GHSA-g8m3-5g58-fq7m', ['< 6.27.0', '>= 7.0.0, < 7.28.0', '>= 8.0.0, < 8.5.0']],
  ['undici', 'GHSA-jr45-8vmc-qm54', ['>= 7.0.0, < 7.29.0', '>= 8.0.0, < 8.9.0']],
  ['undici', 'GHSA-m8rv-5g2x-5cg5', ['< 6.28.0', '>= 7.0.0, < 7.29.0', '>= 8.0.0, < 8.9.0']],
  ['undici', 'GHSA-p88m-4jfj-68fv', ['< 6.27.0', '>= 7.0.0, < 7.28.0', '>= 8.0.0, < 8.5.0']],
  ['undici', 'GHSA-phc3-fgpg-7m6h', ['>= 7.17.0, < 7.24.0']],
  ['undici', 'GHSA-pmjh-fq2x-6v4x', ['>= 7.11.0, < 7.29.1', '>= 8.0.0, < 8.10.2']],
  ['undici', 'GHSA-pr7r-676h-xcf6', ['>= 7.0.0, < 7.28.0', '>= 8.0.0, < 8.5.0']],
  ['undici', 'GHSA-qrxm-fqhp-jwvm', ['>= 4.2.1, < 6.29.1', '>= 7.0.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  ['undici', 'GHSA-r53p-7pc4-xj5r', ['< 6.28.1', '>= 7.0.0, < 7.29.1', '>= 8.0.0, < 8.10.2']],
  ['undici', 'GHSA-rfgv-xxqx-mfg5', ['>= 6.7.0, < 6.28.1', '>= 7.0.0, < 7.29.1', '>= 8.0.0, < 8.10.2']],
  ['undici', 'GHSA-rx4f-c7p8-82vq', ['>= 7.0.0, < 7.29.1', '>= 8.0.0, < 8.10.2']],
  ['undici', 'GHSA-v3r7-h72x-cjcm', ['< 6.28.0', '>= 7.0.0, < 7.29.0', '>= 8.0.0, < 8.9.0']],
  ['undici', 'GHSA-v9p9-hfj2-hcw8', ['< 6.24.0', '>= 7.0.0, < 7.24.0']],
  ['undici', 'GHSA-vrm6-8vpv-qv8q', ['< 6.24.0', '>= 7.0.0, < 7.24.0']],
  ['undici', 'GHSA-vxpw-j846-p89q', ['< 6.27.0', '>= 7.0.0, < 7.28.0', '>= 8.0.0, < 8.5.0']],
  ['undici', 'GHSA-xjj6-f33q-929c', ['>= 6.23.0, < 6.29.1', '>= 7.18.0, < 7.30.1', '>= 8.0.0, < 8.12.2']],
  ['vite', 'GHSA-p4f5-76q4-ffq7', ['>= 4.0.0, < 6.4.6', '>= 7.0.0, < 7.3.8', '>= 8.0.0, < 8.1.7', '>= 8.2.0, < 8.2.5', '>= 8.3.0, < 8.3.7']],
  ['vitest', 'GHSA-82fw-gwwq-j7x9', ['>= 2.1.0, < 4.1.11', '>= 5.0.0-beta.1, < 5.0.0-rc.2']],
  ['ws', 'GHSA-25qv-j4h4-x525', ['>= 2.0.0, < 5.2.10', '>= 6.0.0, < 6.2.9', '>= 7.0.0, < 7.5.16', '>= 8.0.0, < 8.23.4']],
  ['ws', 'GHSA-37g9-w4hg-h9qr', ['< 5.2.8', '>= 6.0.0, < 6.2.7', '>= 7.0.0, < 7.5.14', '>= 8.0.0, < 8.23.0']],
  ['ws', 'GHSA-3h5v-q93c-6h6q', ['>= 2.1.0, < 5.2.4', '>= 6.0.0, < 6.2.3', '>= 7.0.0, < 7.5.10', '>= 8.0.0, < 8.17.1']],
  ['ws', 'GHSA-58qx-3vcg-4xpx', ['>= 8.0.0, < 8.20.1']],
  ['ws', 'GHSA-8862-65x6-997w', ['>= 2.0.0, < 5.2.10', '>= 6.0.0, < 6.2.9', '>= 7.0.0, < 7.5.16', '>= 8.0.0, < 8.23.4']],
  ['ws', 'GHSA-96hv-2xvq-fx4p', ['>= 1.1.0, < 5.2.5', '>= 6.0.0, < 6.2.4', '>= 7.0.0, < 7.5.11', '>= 8.0.0, < 8.21.0']],
  ['ws', 'GHSA-rx28-c24h-x234', ['< 5.2.9', '>= 6.0.0, < 6.2.8', '>= 7.0.0, < 7.5.15', '>= 8.0.0, < 8.23.2']],
  ['ws', 'GHSA-w7p6-25gg-jppr', ['>= 5.0.0, < 5.2.9', '>= 6.0.0, < 6.2.8', '>= 7.0.0, < 7.5.15', '>= 8.0.0, < 8.23.2']],
  ['xlsx', 'GHSA-4r6h-8v6p-xvw6', ['< 0.19.3']],
  ['xlsx', 'GHSA-5pgg-2g8v-p4x9', ['< 0.20.2']],
  // GHSA-qvv5-jq5g-4cgg: 6.17.16 is a mis-numbered release that sorts above 6.7.22; npm marks it deprecated as
  // affected by the same advisory.
  ['@whiskeysockets/baileys', 'GHSA-qvv5-jq5g-4cgg', ['< 6.7.22', '= 6.17.16', '>= 7.0.0-rc.1, < 7.0.0-rc12']],
  // bcrypt 5 installs through @mapbox/node-pre-gyp 1, which pins tar 6, and tar 6 has no patched release.
  ['bcrypt', 'tar 6 through @mapbox/node-pre-gyp', ['< 6.0.0']],
  ['node-telegram-bot-api', 'request through the Telegram SDK', ['< 1.0.0']],
];

/**
 * The lowest version a pack's published range for each dependency may start at, with the reason. A range that admits
 * a lower release lets an application that installs the pack receive the vulnerable one.
 * @type {ReadonlyArray<readonly [string, string, string]>}
 */
const PUBLISHED_FLOORS = [
  ['@whiskeysockets/baileys', '6.7.22', 'GHSA-qvv5-jq5g-4cgg'],
  ['bcrypt', '6.0.0', 'bcrypt 5 installs tar 6 through @mapbox/node-pre-gyp'],
  ['node-telegram-bot-api', '1.0.0', '0.x depends on the legacy request transport'],
  ['nodemailer', '10.1.4', 'GHSA-85x2-q946-cp5h, GHSA-8c8m-p3m8-cjg8, GHSA-m943-m63m-w62w'],
  ['sigstore', '4.1.1', 'GHSA-52v5-jr5w-gjxr'],
  ['uuid', '11.1.1', 'GHSA-w5hq-g745-h8pq'],
  ['ws', '8.23.4', 'GHSA-25qv-j4h4-x525, GHSA-8862-65x6-997w'],
];

/** Dependencies no pack may declare, with the reason. */
const REMOVED_DEPENDENCIES = [['xlsx', 'npm serves no patched release (GHSA-4r6h-8v6p-xvw6, GHSA-5pgg-2g8v-p4x9)']];

/**
 * @param {string} text
 * @returns {{ main: [number, number, number], pre: string }}
 */
function parseVersion(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(text.trim());
  if (!match) throw new Error(`not a version: ${text}`);
  return { main: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? '' };
}

/**
 * Semver order (https://semver.org/#spec-item-11): the numbers first, then a prerelease sorts before its release, and
 * two prereleases compare identifier by identifier: numeric identifiers as numbers and below alphanumeric ones, the
 * rest in ASCII order, and a shorter list first when one is a prefix of the other.
 */
function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a.main[i] !== b.main[i]) return a.main[i] - b.main[i];
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  const left = a.pre.split('.');
  const right = b.pre.split('.');
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] === right[i]) continue;
    const leftNumeric = /^\d+$/.test(left[i]);
    const rightNumeric = /^\d+$/.test(right[i]);
    if (leftNumeric && rightNumeric) return Number(left[i]) - Number(right[i]);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return left[i] < right[i] ? -1 : 1;
  }
  return left.length - right.length;
}

/** True when `version` meets every comparator of `range` (comparators joined by commas, as advisories write them). */
function inRange(version, range) {
  const v = parseVersion(version);
  return range.split(',').every((part) => {
    const match = /^\s*(<=|>=|<|>|=)\s*(\S+)\s*$/.exec(part);
    if (!match) throw new Error(`not a comparator: ${part}`);
    const order = compare(v, parseVersion(match[2]));
    switch (match[1]) {
      case '<':
        return order < 0;
      case '<=':
        return order <= 0;
      case '>':
        return order > 0;
      case '>=':
        return order >= 0;
      default:
        return order === 0;
    }
  });
}

/** Every version of a package that the lockfile resolves, from its `name@version` keys. */
function resolvedVersions(name, lockfile = LOCKFILE) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const key = new RegExp(`^  '?${escaped}@(\\d+\\.\\d+\\.\\d+[^':\\s(]*)`, 'gm');
  return [...new Set([...lockfile.matchAll(key)].map((match) => match[1]))];
}

/**
 * The lowest version a published range admits: the lowest among its `||` alternatives, each an exact version or one
 * opened by ^, ~, >= or =, with any upper bound after it ignored. Any other shape is refused.
 */
function rangeFloor(range) {
  const floors = range.split('||').map((alternative) => {
    const match = /^\s*(?:\^|~|>=|=)?\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s+<\S+)?\s*$/.exec(alternative);
    if (!match) throw new Error(`unsupported range: ${range}`);
    return match[1];
  });
  return floors.sort((a, b) => compare(parseVersion(a), parseVersion(b)))[0];
}

test('reads comparators the way the advisory database writes them', () => {
  assert.equal(inRange('1.16.1', '>= 1.16.0, <= 1.16.1'), true);
  assert.equal(inRange('1.16.2', '>= 1.16.0, <= 1.16.1'), false);
  assert.equal(inRange('6.0.6', '= 6.0.6'), true);
  assert.equal(inRange('6.17.16', '< 6.7.22'), false);
  assert.equal(inRange('6.17.16', '= 6.17.16'), true);
  assert.equal(inRange('5.0.0-beta.10', '>= 5.0.0-beta.6, < 5.0.5'), true);
  assert.equal(inRange('5.0.0-beta.2', '>= 5.0.0-beta.6, < 5.0.5'), false);
  assert.equal(inRange('7.0.0-rc.1', '>= 7.0.0-rc.1, < 7.0.0-rc12'), true);
});

test('reads the lowest version of a published range', () => {
  assert.equal(rangeFloor('^8.23.0'), '8.23.0');
  assert.equal(rangeFloor('>=6.7.22'), '6.7.22');
  assert.equal(rangeFloor('6.7.24'), '6.7.24');
  assert.equal(rangeFloor('^2.0.0 || ^4.1.1'), '2.0.0');
  assert.equal(rangeFloor('>=1.0.0 <2.0.0'), '1.0.0');
  assert.throws(() => rangeFloor('latest'));
});

test('finds scoped and unscoped packages among the lockfile keys', () => {
  const fixture = "packages:\n\n  '@scope/pkg@1.2.3':\n    resolution: {}\n\n  plain@4.5.6-rc.1:\n    resolution: {}\n";
  assert.deepEqual(resolvedVersions('@scope/pkg', fixture), ['1.2.3']);
  assert.deepEqual(resolvedVersions('plain', fixture), ['4.5.6-rc.1']);
  assert.ok(resolvedVersions('undici').length > 0, 'pnpm-lock.yaml resolves no undici: the check reads the wrong file');
});

for (const [name, advisory, ranges] of PATCHED_ADVISORIES) {
  test(`pnpm-lock.yaml resolves no ${name} release that ${advisory} names`, () => {
    const vulnerable = resolvedVersions(name).filter((version) => ranges.some((range) => inRange(version, range)));
    assert.deepEqual(vulnerable, [], `${name} ${vulnerable.join(', ')} is inside ${advisory} (${ranges.join(' || ')})`);
  });
}

test('each pack range for a patched dependency starts at a patched release', () => {
  const problems = [];
  let checked = 0;
  for (const { dir, pkg } of listWorkspacePackages(root)) {
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const [name, patched, reason] of PUBLISHED_FLOORS) {
        const range = pkg[field]?.[name];
        if (typeof range !== 'string' || range.startsWith('workspace:')) continue;
        checked += 1;
        const floor = rangeFloor(range);
        if (compare(parseVersion(floor), parseVersion(patched)) < 0) {
          problems.push(`${dir} ${field}.${name} ${JSON.stringify(range)} admits ${floor}, below ${patched} (${reason})`);
        }
      }
    }
  }
  assert.ok(checked >= 10, `checked only ${checked} ranges; the walk is wrong`);
  assert.deepEqual(problems, []);
});

test('no pack depends on a package that has no patched release', () => {
  const problems = [];
  for (const { dir, pkg } of listWorkspacePackages(root)) {
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const [name, reason] of REMOVED_DEPENDENCIES) {
        if (pkg[field]?.[name] !== undefined) problems.push(`${dir} ${field}.${name}: ${reason}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('the WhatsApp pack excludes the vulnerable Baileys release above its peer floor', () => {
  const whatsapp = JSON.parse(fs.readFileSync(path.join(root, 'registry/curated/channels/whatsapp/package.json'), 'utf8'));
  assert.equal(whatsapp.peerDependencies['@whiskeysockets/baileys'], '>=6.7.22 <6.17.16 || >=6.17.17');
});
