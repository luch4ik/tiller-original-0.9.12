// Pulls the canonical shader sources out of GenShaders.kt and emits the GLSL
// fixture page used for stills. Node only; no dependencies.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../..');
const kt = readFileSync(resolve(root, 'mobile/composeApp/src/commonMain/kotlin/online/luchik/helm/ui/fx/GenShaders.kt'), 'utf8');

function block(name) {
  const re = new RegExp(`const val ${name} = ((?:[^"]|"(?!""))*?)"""([\\s\\S]*?)"""`);
  const m = kt.match(re);
  if (!m) throw new Error(`no block ${name}`);
  const prefix = m[1]; // e.g. `HEAD + LIB + ` or ``
  let body = m[2];
  let out = '';
  for (const part of prefix.split('+').map(s => s.trim()).filter(Boolean)) {
    if (part === 'HEAD' || part === 'LIB') out += block(part);
  }
  return out + body;
}
// REVEAL has its own uniform header inline, then `+ LIB +` — handle that shape.
function reveal() {
  const m = kt.match(/const val REVEAL = """([\s\S]*?)"""\s*\+\s*LIB\s*\+\s*"""([\s\S]*?)"""/);
  if (!m) throw new Error('no REVEAL');
  return m[1] + block('LIB') + m[2];
}

const FILES = {
  OrbShader: 'mobile/composeApp/src/commonMain/kotlin/online/luchik/helm/ui/fx/OrbShader.kt',
  BackdropShader: 'mobile/composeApp/src/commonMain/kotlin/online/luchik/helm/ui/fx/BackdropShader.kt',
};

/**
 * `const val NAME = """..""" + OTHER + Object.OTHER + """..."""` → the concatenated text, resolving
 * each identifier to its own const (same file, or `Object.NAME` through FILES).
 */
function resolveConst(file, name, depth = 0) {
  if (depth > 8) throw new Error(`const chain too deep at ${name}`);
  const src = readFileSync(resolve(root, file), 'utf8');
  const decl = `const val ${name} = `;
  const start = src.indexOf(decl);
  if (start < 0) throw new Error(`no ${name} in ${file}`);
  let i = start + decl.length;
  let out = '';
  for (;;) {
    while (i < src.length && /\s/.test(src[i])) i++;
    if (src.startsWith('"""', i)) {
      const end = src.indexOf('"""', i + 3);
      if (end < 0) throw new Error(`unterminated raw string in ${name}`);
      out += src.slice(i + 3, end);
      i = end + 3;
    } else {
      const m = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?/.exec(src.slice(i));
      if (!m) throw new Error(`cannot parse ${name} in ${file} near ${src.slice(i, i + 30)}`);
      i += m[0].length;
      const [obj, member] = m[0].includes('.') ? m[0].split('.') : [null, m[0]];
      const f = obj ? FILES[obj] : file;
      if (!f) throw new Error(`unknown object ${obj} referenced by ${name}`);
      out += resolveConst(f, member, depth + 1);
    }
    while (i < src.length && /[ \t]/.test(src[i])) i++;
    if (src[i] === '+') { i++; continue; }
    break;
  }
  return out;
}

export const sources = {
  orb: resolveConst(FILES.OrbShader, 'SOURCE'),
  backdrop: resolveConst(FILES.BackdropShader, 'SOURCE'),
  image: block('IMAGE'),
  video: block('VIDEO'),
  music: block('MUSIC'),
  speech: block('SPEECH'),
  model: block('MODEL'),
  reveal: reveal(),
};

/** SkSL/AGSL (the portable subset GenShaders.kt commits to) -> GLSL ES 3.00. */
export function toGlsl(sksl) {
  let s = sksl
    .replace(/layout\(color\)\s*/g, '')
    .replace(/\bfloat2\b/g, 'vec2')
    .replace(/\bhalf4\b/g, 'vec4')
    .replace(/\bfloat4\b/g, 'vec4')
    .replace(/uniform shader content;/g, 'uniform sampler2D content;')
    .replace(/content\.eval\(\s*frag\s*\)/g, 'texture(content, frag / uRes)')
    .replace(/vec4 main\(vec2 frag\)/, 'vec4 tillerMain(vec2 frag)');
  return `#version 300 es
precision highp float;
out vec4 fragColor;
${s}
void main() { fragColor = tillerMain(vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y)); }
`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  // The web client no longer draws these shaders (its background is a static
  // neutral ground), so only the stills fixture is written now.
  const outDir = resolve(root, 'tmp/genfx');
  mkdirSync(outDir, { recursive: true });
  const glsl = Object.fromEntries(Object.entries(sources).map(([k, v]) => [k, toGlsl(v)]));
  writeFileSync(resolve(outDir, 'shaders.json'), JSON.stringify({ sksl: sources, glsl }, null, 1));
  const html = readFileSync(resolve(here, 'fixture.html'), 'utf8').replace('/*__SHADERS__*/', JSON.stringify(glsl));
  writeFileSync(resolve(outDir, 'fixture.html'), html);
  console.log('wrote', resolve(outDir, 'fixture.html'), Object.keys(glsl).join(','));
}
