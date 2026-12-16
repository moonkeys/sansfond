// Moteur de rendu WebGL2 : calcule la couche alpha (fond vert, masque IA ou les deux),
// l'affine, puis nettoie les couleurs du bord. Sert à l'aperçu ET à l'export.

const VERT = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const COMMON = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
out vec4 outColor;
vec2 chroma(vec3 c) {
  return vec2(-0.1146 * c.r - 0.3854 * c.g + 0.5 * c.b,
               0.5 * c.r - 0.4542 * c.g - 0.0458 * c.b);
}
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec3 fromYC(float y, vec2 c) {
  return vec3(y + 1.5748 * c.y, y - 0.1873 * c.x - 0.4681 * c.y, y + 1.8556 * c.x);
}
// Part de la teinte clé présente dans une couleur : 1 = fond pur, 0 = neutre ou autre teinte.
float keyAmount(vec2 c, vec2 key) {
  float len = max(length(key), 1e-4);
  vec2 k = key / len;
  float along = dot(c, k);
  float across = abs(c.x * k.y - c.y * k.x);
  return max(0.0, along - across * 0.8) / len;
}`;

// 1. Alpha brut. Modes : 0 = couleur, 1 = IA, 2 = couleur dans l'écran vert et IA autour.
const FRAG_ALPHA = `${COMMON}
uniform sampler2D uSrc, uMatte, uTrust, uTouch;
uniform vec2 uPx;
uniform int uMode;
uniform vec3 uKey;
uniform vec2 uRange, uCut;
uniform float uShade;
uniform vec4 uTouchRect;
void main() {
  // Retouches au pinceau : rouge = enlever, vert = garder.
  vec2 touch = texture(uTouch, uTouchRect.xy + uv * uTouchRect.zw).rg;
  float a = 1.0;
  if (uMode != 1) {
    // La couleur des vidéos et JPEG est souvent sous-échantillonnée : on lisse la teinte seule.
    vec3 c = texture(uSrc, uv).rgb * 2.0;
    c += texture(uSrc, uv + uPx * vec2( 0.75,  0.75)).rgb;
    c += texture(uSrc, uv + uPx * vec2(-0.75,  0.75)).rgb;
    c += texture(uSrc, uv + uPx * vec2( 0.75, -0.75)).rgb;
    c += texture(uSrc, uv + uPx * vec2(-0.75, -0.75)).rgb;
    c /= 6.0;
    float s = keyAmount(chroma(c), chroma(uKey));
    // Le tissu à l'ombre est moins coloré : on le juge comme s'il était éclairé.
    float lit = clamp(luma(uKey) / max(luma(c), 0.02), 1.0, 3.0);
    s *= mix(1.0, lit, uShade * smoothstep(0.1, 0.3, s));
    a = clamp((uRange.y - s) / max(uRange.y - uRange.x, 1e-3), 0.0, 1.0);
  }
  if (uMode != 0) {
    float m = smoothstep(uCut.x, uCut.y, texture(uMatte, uv).r);
    a *= uMode == 2 ? mix(m, 1.0, max(texture(uTrust, uv).r, touch.g)) : m;
  }
  if (uMode != 2) a = max(a, touch.g);
  outColor = vec4(a * (1.0 - touch.r), 0.0, 0.0, 1.0);
}`;

// 2. Rétrécir / élargir
const FRAG_MORPH = `${COMMON}
uniform sampler2D uAlpha;
uniform vec2 uPx;
uniform float uGrow;
void main() {
  float a = texture(uAlpha, uv).r;
  float r = abs(uGrow);
  for (int ring = 1; ring <= 4; ring++) {
    float rr = r * float(ring) / 4.0;
    for (int i = 0; i < 16; i++) {
      float t = float(i) * 0.3926991;
      float s = texture(uAlpha, uv + uPx * rr * vec2(cos(t), sin(t))).r;
      a = uGrow > 0.0 ? max(a, s) : min(a, s);
    }
  }
  outColor = vec4(a, 0.0, 0.0, 1.0);
}`;

// 3. Adoucir (flou gaussien séparable)
const FRAG_BLUR = `${COMMON}
uniform sampler2D uAlpha;
uniform vec2 uDir;
void main() {
  float sum = 0.0, w = 0.0;
  for (int i = -8; i <= 8; i++) {
    float x = float(i) / 8.0;
    float g = exp(-x * x * 3.0);
    sum += texture(uAlpha, uv + uDir * x).r * g;
    w += g;
  }
  outColor = vec4(sum / w, 0.0, 0.0, 1.0);
}`;

// 4. Couleur finale, alpha non prémultiplié
const FRAG_FINAL = `${COMMON}
uniform sampler2D uSrc, uAlpha;
uniform vec2 uPx;
uniform int uMode, uView;
uniform vec3 uKey;
uniform float uSpill, uRadius;
uniform bool uClean;
void main() {
  vec2 p = vec2(uv.x, 1.0 - uv.y);
  vec4 src = texture(uSrc, p);
  float a = texture(uAlpha, p).r * src.a;
  if (uView == 1) { outColor = src; return; }
  if (uView == 2) { outColor = vec4(vec3(a), 1.0); return; }
  if (a < 0.004) { outColor = vec4(0.0); return; }
  vec3 c = src.rgb;

  if (uMode == 0) {
    // Retire la part de fond mélangée aux pixels semi-transparents...
    vec3 f = clamp((c - (1.0 - a) * uKey) / max(a, 0.15), 0.0, 1.0);
    c = mix(c, f, uSpill);
  } else if (uClean && a < 0.99) {
    // Estime la vraie couleur du sujet et du fond autour du pixel pour éviter un liseré.
    vec3 fSum = vec3(0.0), bSum = vec3(0.0);
    float fw = 1e-4, bw = 1e-4;
    for (int ring = 1; ring <= 5; ring++) {
      float r = uRadius * float(ring) / 5.0;
      for (int i = 0; i < 12; i++) {
        float t = float(i) * 0.5235988 + float(ring) * 0.35;
        vec2 q = p + uPx * r * vec2(cos(t), sin(t));
        vec3 s = texture(uSrc, q).rgb;
        float m = texture(uAlpha, q).r;
        float wf = m * m * m, wb = (1.0 - m) * (1.0 - m);
        fSum += s * wf; fw += wf;
        bSum += s * wb; bw += wb;
      }
    }
    if (fw > 0.05) {
      vec3 f = fSum / fw;
      vec3 b = bw > 0.05 ? bSum / bw : c;
      c = clamp(f + a * (c - a * f - (1.0 - a) * b), 0.0, 1.0);
    }
  }
  if (uMode != 1) {
    // ...puis le reflet coloré qui reste sur le sujet.
    vec2 ck = chroma(uKey), cc = chroma(c);
    cc -= ck * keyAmount(cc, ck) * uSpill;
    c = clamp(fromYC(luma(c), cc), 0.0, 1.0);
  }
  outColor = vec4(c, a);
}`;

export class Compositor {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl2', {
      alpha: true, premultipliedAlpha: false, preserveDrawingBuffer: true,
      antialias: false, depth: false, powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 indisponible');
    this.gl = gl;
    // Windows peut réinitialiser la carte graphique en plein travail : on repart dès qu'elle revient.
    canvas.addEventListener('webglcontextlost', (e) => e.preventDefault());
    canvas.addEventListener('webglcontextrestored', () => { this.#setup(); this.onRestore?.(); });
    this.#setup();
  }

  get lost() { return this.gl.isContextLost(); }

  #setup() {
    const { gl } = this;
    this.programs = {
      alpha: this.#program(FRAG_ALPHA), morph: this.#program(FRAG_MORPH),
      blur: this.#program(FRAG_BLUR), final: this.#program(FRAG_FINAL),
    };
    gl.bindVertexArray(gl.createVertexArray());
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.src = this.#texture();
    this.matte = this.#texture();
    this.trust = this.#texture();
    this.touch = this.#texture();
    this.touchRect = [0, 0, 1, 1];
    this.targets = [];
    this.width = this.height = 0;
    this.setMatte(null);
    this.setTrust(null);
    this.setTouch(null);
  }

  #shader(type, code) {
    const gl = this.gl, s = gl.createShader(type);
    gl.shaderSource(s, code);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    return s;
  }

  #program(frag) {
    const gl = this.gl, p = gl.createProgram();
    gl.attachShader(p, this.#shader(gl.VERTEX_SHADER, VERT));
    gl.attachShader(p, this.#shader(gl.FRAGMENT_SHADER, frag));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const loc = {};
    const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const { name } = gl.getActiveUniform(p, i);
      loc[name] = gl.getUniformLocation(p, name);
    }
    return { p, loc };
  }

  #texture() {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  }

  #resize(w, h) {
    if (w === this.width && h === this.height) return;
    const gl = this.gl;
    this.canvas.width = this.width = w;
    this.canvas.height = this.height = h;
    for (const t of this.targets) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
    this.targets = [0, 1].map(() => {
      const tex = this.#texture();
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, w, h, 0, gl.RED, gl.UNSIGNED_BYTE, null);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return { tex, fb };
    });
  }

  /** source : ImageBitmap, <video> ou canvas */
  setSource(source, w, h) {
    this.#resize(w, h);
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.src);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  /** matte : { data: Uint8Array, width, height }, ou null pour tout garder */
  setMatte(matte) {
    this.#grey(this.matte, matte ?? { data: new Uint8Array([255]), width: 1, height: 1 });
  }

  /** Zones où la couleur décide seule, en mode combiné ; null : nulle part. */
  setTrust(map) {
    this.#grey(this.trust, map ?? { data: new Uint8Array([0]), width: 1, height: 1 });
  }

  /** Retouches : canvas noir, rouge et vert, et la part [x, y, l, h] qui couvre l'image affichée. */
  setTouch(source, rect = [0, 0, 1, 1]) {
    const gl = this.gl;
    this.touchRect = rect;
    gl.bindTexture(gl.TEXTURE_2D, this.touch);
    if (source) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  }

  /** Relit l'image rendue : RGBA non prémultiplié, première ligne en bas. */
  read(buffer) {
    const gl = this.gl, n = this.width * this.height * 4;
    const px = buffer?.length === n ? buffer : new Uint8Array(n);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return px;
  }

  #grey(tex, { data, width, height }) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, data);
  }

  #pass({ p, loc }, target, textures, set) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target?.fb ?? null);
    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(p);
    Object.entries(textures).forEach(([name, tex], i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(loc[name], i);
    });
    gl.activeTexture(gl.TEXTURE0);
    if (loc.uPx) gl.uniform2f(loc.uPx, 1 / this.width, 1 / this.height);
    set(loc);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  render(s, view = 'result') {
    const gl = this.gl, { alpha, morph, blur, final } = this.programs;
    const mode = { chroma: 0, ai: 1, mix: 2 }[s.mode];
    const key = s.key.map((v) => v / 255);
    const hi = 1 - (s.tolerance / 100) * 0.9, lo = hi * (1 - s.softness / 100) * 0.97;
    const half = 0.48 * (1 - s.hardness / 100) + 0.01, mid = 0.02 + (s.threshold / 100) * 0.96;

    let [cur, next] = this.targets;
    const swap = () => { [cur, next] = [next, cur]; };
    this.#pass(alpha, cur, { uSrc: this.src, uMatte: this.matte, uTrust: this.trust, uTouch: this.touch }, (u) => {
      gl.uniform1i(u.uMode, mode);
      gl.uniform3fv(u.uKey, key);
      gl.uniform2f(u.uRange, lo, hi);
      gl.uniform2f(u.uCut, Math.max(0, mid - half), Math.min(1, mid + half));
      gl.uniform1f(u.uShade, s.shade / 100);
      gl.uniform4fv(u.uTouchRect, this.touchRect);
    });
    if (s.grow) {
      this.#pass(morph, next, { uAlpha: cur.tex }, (u) => gl.uniform1f(u.uGrow, s.grow));
      swap();
    }
    if (s.feather) {
      for (const dir of [[s.feather / this.width, 0], [0, s.feather / this.height]]) {
        this.#pass(blur, next, { uAlpha: cur.tex }, (u) => gl.uniform2fv(u.uDir, dir));
        swap();
      }
    }
    this.#pass(final, null, { uSrc: this.src, uAlpha: cur.tex }, (u) => {
      gl.uniform1i(u.uMode, mode);
      gl.uniform1i(u.uView, { result: 0, original: 1, matte: 2 }[view]);
      gl.uniform3fv(u.uKey, key);
      gl.uniform1f(u.uSpill, s.spill / 100);
      gl.uniform1i(u.uClean, s.clean ? 1 : 0);
      gl.uniform1f(u.uRadius, Math.max(4, Math.max(this.width, this.height) / 110));
    });
  }
}
