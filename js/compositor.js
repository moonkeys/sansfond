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
uniform sampler2D uSrc, uMatte, uTrust, uTouch, uPlate, uObjects;
uniform vec2 uPx;
uniform int uMode;
uniform vec2 uRange, uCut;
uniform float uShade;
uniform vec4 uTouchRect;
void main() {
  // Retouches au pinceau : rouge = enlever, vert = garder.
  vec2 touch = texture(uTouch, uTouchRect.xy + uv * uTouchRect.zw).rg;
  // Objets choisis au clic, mêmes canaux ; leur contour sera recalé sur l'image.
  vec2 object = texture(uObjects, uTouchRect.xy + uv * uTouchRect.zw).rg;
  float a = 1.0;
  if (uMode != 1) {
    // La couleur des vidéos et JPEG est souvent sous-échantillonnée : on lisse la teinte seule.
    vec3 c = texture(uSrc, uv).rgb * 2.0;
    c += texture(uSrc, uv + uPx * vec2( 0.75,  0.75)).rgb;
    c += texture(uSrc, uv + uPx * vec2(-0.75,  0.75)).rgb;
    c += texture(uSrc, uv + uPx * vec2( 0.75, -0.75)).rgb;
    c += texture(uSrc, uv + uPx * vec2(-0.75, -0.75)).rgb;
    c /= 6.0;
    // Un fond vert n'est jamais éclairé partout pareil : on compare à sa couleur à cet endroit.
    vec3 key = texture(uPlate, uv).rgb;
    float s = keyAmount(chroma(c), chroma(key));
    // Le tissu à l'ombre est moins coloré : on le juge comme s'il était éclairé.
    float lit = clamp(luma(key) / max(luma(c), 0.02), 1.0, 3.0);
    s *= mix(1.0, lit, uShade * smoothstep(0.1, 0.3, s));
    a = clamp((uRange.y - s) / max(uRange.y - uRange.x, 1e-3), 0.0, 1.0);
  }
  if (uMode != 0) {
    float m = smoothstep(uCut.x, uCut.y, texture(uMatte, uv).r);
    a *= uMode == 2 ? mix(m, 1.0, max(max(texture(uTrust, uv).r, touch.g), object.g)) : max(m, object.g);
  }
  // Sur fond vert, garder un objet ne doit pas ramener le vert qui l'entoure.
  if (uMode == 0) a = max(a, smoothstep(0.7, 1.0, object.g));
  a *= 1.0 - object.r;
  if (uMode != 2) a = max(a, touch.g);
  a *= 1.0 - touch.r;
  // Second canal : à quel point le pixel est hésitant.
  outColor = vec4(a, 4.0 * a * (1.0 - a), 0.0, 1.0);
}`;

// 2. Couleurs sûres du sujet (uSide = 1) ou du fond (0), loin de tout bord. Les mipmaps de ce
// résultat donnent, en chaque point, la couleur sûre la plus proche.
const FRAG_SURE = `${COMMON}
uniform sampler2D uSrc, uAlpha;
uniform float uSide, uBand;
uniform bool uBackWide;
void main() {
  // Le fond est pris jusqu'au contact du sujet : une ombre large y compte, une mèche fine s'y noie.
  float a = texture(uAlpha, uv).r, wide = textureLod(uAlpha, uv, uBand).r;
  float w = uSide > 0.5 ? smoothstep(0.96, 0.995, min(a, wide)) : 1.0 - smoothstep(0.005, 0.04, uBackWide ? max(a, wide) : a);
  outColor = vec4(texture(uSrc, uv).rgb * w, w);
}`;
const NEAREST = `
/** Couleur sûre la plus proche ; from : niveau de détail de départ, en puissances de deux. */
vec4 nearest(sampler2D sure, vec2 p, float from) {
  vec4 sum = vec4(0.0);
  for (int i = 0; i < 8; i++) {
    sum += textureLod(sure, p, from + float(i)) * (1.0 - min(sum.a, 1.0));
    if (sum.a > 0.9) break;
  }
  return vec4(sum.rgb / max(sum.a, 1e-4), min(1.0, sum.a * 8.0));
}`;

// Après les bords : liserés laissés par un objet enlevé.
const FRAG_RIM = `${COMMON}
uniform sampler2D uAlpha, uObjects;
uniform vec2 uReach;
uniform float uLevel;
uniform vec4 uTouchRect;
void main() {
  // Le contour d'un objet enlevé ne tombe jamais pile sur celui du sujet : il en reste un fin liseré.
  // Tout près de l'objet, on ne garde que ce qui touche une zone pleine du sujet.
  float a = texture(uAlpha, uv).r, erased = 0.0, body = textureLod(uAlpha, uv, uLevel).r;
  if (a > 0.0) {
    for (int i = 0; i < 12; i++) {
      float t = float(i) * 0.5236;
      vec2 at = uv + vec2(cos(t), sin(t)) * uReach;
      erased = max(erased, texture(uObjects, uTouchRect.xy + at * uTouchRect.zw).r);
      body = max(body, textureLod(uAlpha, at, uLevel).r);
    }
    a *= mix(1.0, smoothstep(0.7, 0.95, body), smoothstep(0.3, 0.7, erased));
  }
  outColor = vec4(a, 4.0 * a * (1.0 - a), 0.0, 1.0);
}`;

// 3. Bords : chaque pixel hésitant est un mélange du sujet et du fond voisins ; on en retrouve la part.
// C'est ce qui rend les mèches de cheveux et le flou de mouvement.
const FRAG_REFINE = `${COMMON}
${NEAREST}
uniform sampler2D uSrc, uAlpha, uFront, uBack, uTouch, uMatte;
uniform float uBand, uDetail, uBusy, uSoft, uFrom, uLimit;
uniform vec2 uReach;
uniform vec4 uTouchRect;
void main() {
  float a = texture(uAlpha, uv).r;
  float wide = textureLod(uAlpha, uv, uBand).r;
  if (wide > 0.005 && wide < 0.995) {
    vec3 c = texture(uSrc, uv).rgb;
    vec4 f = nearest(uFront, uv, 0.0), b = nearest(uBack, uv, uFrom), around = nearest(uBack, uv, 3.0);
    // Sujet et fond trop semblables, couleur étrangère aux deux, ou fond chargé de détails :
    // on garde la première estimation.
    vec3 d = f.rgb - b.rgb;
    float span = max(dot(d, d), 1e-4), t = dot(c - b.rgb, d) / span;
    vec3 off = c - b.rgb - t * d;
    float trust = f.a * b.a * smoothstep(0.015, 0.06, span) * (1.0 - smoothstep(0.025, 0.12, dot(off, off) / span));
    vec3 busy = b.rgb - around.rgb;
    trust *= 1.0 - smoothstep(uBusy * 0.25, uBusy, dot(busy, busy));
    trust *= smoothstep(0.005, 0.08, wide) * (1.0 - smoothstep(0.92, 0.995, wide));
    // Seul un contour flou peut cacher du fond dans un pixel jugé opaque : sans cela, des cheveux gris
    // passeraient pour un mélange de peau et de vert.
    if (t < a) trust *= mix(1.0, smoothstep(0.08, 0.26, textureLod(uAlpha, uv, uSoft).g), smoothstep(0.5, 1.0, a));
    if (uLimit > 0.0) {
      // Par distance : seule une silhouette bien détachée se lit dans les couleurs. Un sol qui passe tout
      // près de la limite y sèmerait des pointillés.
      float near = 0.0, far = 1.0;
      for (int i = 0; i < 8; i++) {
        float m = texture(uMatte, uv + vec2(cos(float(i) * 0.7854), sin(float(i) * 0.7854)) * uReach).r;
        near = max(near, m);
        far = min(far, m);
      }
      trust *= smoothstep(1.06, 1.16, near / uLimit) * (1.0 - smoothstep(0.8, 0.92, far / uLimit));
    }
    a = mix(a, clamp((t - 0.03) / 0.94, 0.0, 1.0), trust * uDetail);
    vec2 touch = texture(uTouch, uTouchRect.xy + uv * uTouchRect.zw).rg;
    a = max(a, touch.g) * (1.0 - touch.r);
  }
  outColor = vec4(a, 4.0 * a * (1.0 - a), 0.0, 1.0);
}`;

// 4. Rétrécir / élargir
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

// 5. Adoucir (flou gaussien séparable)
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

// 6. Couleur finale, alpha non prémultiplié
const FRAG_FINAL = `${COMMON}
${NEAREST}
uniform sampler2D uSrc, uAlpha, uFront, uBack;
uniform int uMode, uView;
uniform vec3 uKey;
uniform float uSpill;
uniform bool uClean;
void main() {
  vec2 p = vec2(uv.x, 1.0 - uv.y);
  vec4 src = texture(uSrc, p);
  float a = texture(uAlpha, p).r * src.a;
  if (uView == 1) { outColor = src; return; }
  if (uView == 2) { outColor = vec4(vec3(a), 1.0); return; }
  if (a < 0.004) { outColor = vec4(0.0); return; }
  vec3 c = src.rgb;

  if (uClean && a < 0.995) {
    // Retire la part de fond mélangée au pixel. Presque transparent, il n'en reste pas assez
    // pour être fiable : on s'appuie alors sur la couleur du sujet voisin.
    vec4 f = nearest(uFront, p, 0.0), b = nearest(uBack, p, 0.0);
    vec3 own = clamp((c - (1.0 - a) * b.rgb) / max(a, 0.05), 0.0, 1.0);
    vec3 clean = mix(own, mix(f.rgb, own, smoothstep(0.3, 1.0, a)), f.a);
    c = mix(c, clean, b.a);
  }
  if (uMode != 1) {
    // ...puis le reflet coloré qui reste sur le sujet.
    vec2 ck = chroma(uKey), cc = chroma(c);
    cc -= ck * keyAmount(cc, ck) * uSpill;
    c = clamp(fromYC(luma(c), cc), 0.0, 1.0);
  }
  outColor = vec4(c, a);
}`;

// Finesse du premier masque, en points sur le grand côté : en dessous, il faut regarder l'image.
export const BAND = { ai: 240, object: 120, chroma: 60 };
const PASSES = 2;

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
      alpha: this.#program(FRAG_ALPHA), sure: this.#program(FRAG_SURE), refine: this.#program(FRAG_REFINE), rim: this.#program(FRAG_RIM),
      morph: this.#program(FRAG_MORPH), blur: this.#program(FRAG_BLUR), final: this.#program(FRAG_FINAL),
    };
    // Sans ce format, les couleurs voisines sont moins précises, mais tout fonctionne.
    this.float = !!(gl.getExtension('EXT_color_buffer_float') ?? gl.getExtension('EXT_color_buffer_half_float'));
    gl.bindVertexArray(gl.createVertexArray());
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.src = this.#texture();
    this.matte = this.#texture();
    this.trust = this.#texture();
    this.touch = this.#texture();
    this.plate = this.#texture();
    this.objects = this.#texture();
    this.touchRect = [0, 0, 1, 1];
    this.targets = [];
    this.width = this.height = 0;
    this.setMatte(null);
    this.setTrust(null);
    this.setTouch(null);
    this.setPlate(null);
    this.setObjects(null);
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
    for (const t of [...this.targets, ...this.sure ?? []]) { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }
    const target = (tw, th, format) => {
      const tex = this.#texture();
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texStorage2D(gl.TEXTURE_2D, Math.floor(Math.log2(Math.max(tw, th))) + 1, format, tw, th);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return { tex, fb, w: tw, h: th };
    };
    this.targets = [0, 1].map(() => target(w, h, gl.RG8));
    // Couleurs voisines du sujet et du fond : la demi-définition suffit.
    this.sure = [0, 1].map(() => target(Math.max(1, w >> 1), Math.max(1, h >> 1), this.float ? gl.RGBA16F : gl.RGBA8));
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

  /** Couleur du fond vert en chaque endroit : { data RGBA, width, height } ; null : celle des réglages. */
  setPlate(map) {
    const gl = this.gl;
    this.hasPlate = !!map;
    if (!map) return;
    gl.bindTexture(gl.TEXTURE_2D, this.plate);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, map.width, map.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, map.data);
  }

  /** Objets choisis au clic : { data RGBA, width, height }, rouge et vert, sur toute l'image ; null : aucun. */
  setObjects(map) {
    const gl = this.gl;
    this.hasObjects = !!map;
    this.hasErased = !!map?.erased;
    gl.bindTexture(gl.TEXTURE_2D, this.objects);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, map?.width ?? 1, map?.height ?? 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, map?.data ?? new Uint8Array(4));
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
    gl.viewport(0, 0, target?.w ?? this.width, target?.h ?? this.height);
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
    const gl = this.gl, { alpha, sure, refine, rim, morph, blur, final } = this.programs;
    const mode = { chroma: 0, ai: 1, depth: 1, mix: 2 }[s.mode];
    const key = s.key.map((v) => v / 255);
    if (!this.hasPlate) { this.setPlate({ data: new Uint8Array([...s.key.map(Math.round), 255]), width: 1, height: 1 }); this.hasPlate = false; }
    const hi = 1 - (s.tolerance / 100) * 0.9, lo = hi * (1 - s.softness / 100) * 0.97;
    let half = 0.48 * (1 - s.hardness / 100) + 0.01, mid = 0.02 + (s.threshold / 100) * 0.96;
    // Par distance, la limite suit directement le réglage ; à fond, il ne manque que le ciel.
    if (s.mode === 'depth') { half = 0.012 + 0.3 * (s.fade / 100) ** 1.5; mid = 1 - (s.distance ?? 50) / 100; }

    let [cur, next] = this.targets;
    const swap = () => { [cur, next] = [next, cur]; };
    this.#pass(alpha, cur, { uSrc: this.src, uMatte: this.matte, uTrust: this.trust, uTouch: this.touch, uPlate: this.plate, uObjects: this.objects }, (u) => {
      gl.uniform1i(u.uMode, mode);
      gl.uniform2f(u.uRange, lo, hi);
      gl.uniform2f(u.uCut, Math.max(0, mid - half), Math.max(0.004, Math.min(1, mid + half)));
      gl.uniform1f(u.uShade, s.shade / 100);
      gl.uniform4fv(u.uTouchRect, this.touchRect);
    });
    // Largeur de la zone hésitante, en niveaux de mipmap : un masque d'IA est bien plus flou que l'image.
    const keyed = mode !== 1, [front, back] = this.sure, long = Math.max(this.width, this.height);
    const band = Math.max(1, Math.log2(long / (keyed ? BAND.chroma : this.hasObjects ? BAND.object : BAND.ai)));
    const mips = (tex) => { gl.bindTexture(gl.TEXTURE_2D, tex); gl.generateMipmap(gl.TEXTURE_2D); };
    const neighbours = () => {
      mips(cur.tex);
      for (const [target, side] of [[front, 1], [back, 0]]) {
        this.#pass(sure, target, { uSrc: this.src, uAlpha: cur.tex }, (u) => { gl.uniform1f(u.uSide, side); gl.uniform1f(u.uBand, band); gl.uniform1i(u.uBackWide, keyed ? 0 : 1); });
        mips(target.tex);
      }
    };
    if (view !== 'original') {
      neighbours();
      // Chaque passage écarte des couleurs « sûres » celles qui étaient encore mélangées.
      for (let i = 0; s.detail && i < PASSES; i++) {
        this.#pass(refine, next, { uSrc: this.src, uAlpha: cur.tex, uFront: front.tex, uBack: back.tex, uTouch: this.touch, uMatte: this.matte }, (u) => {
          gl.uniform1f(u.uLimit, s.mode === 'depth' ? mid : 0);
          gl.uniform2f(u.uReach, long / 110 / this.width, long / 110 / this.height);
          gl.uniform1f(u.uBand, band);
          gl.uniform1f(u.uSoft, Math.log2(long / 80));
          gl.uniform1f(u.uDetail, s.detail / 100);
          gl.uniform1f(u.uFrom, keyed ? 2.5 : 0);
          gl.uniform1f(u.uBusy, mode === 0 ? 1 : keyed ? 0.01 : 0.001);
          gl.uniform4fv(u.uTouchRect, this.touchRect);
        });
        swap();
        neighbours();
      }
      if (this.hasErased) {
        const reach = long / 110;
        this.#pass(rim, next, { uAlpha: cur.tex, uObjects: this.objects }, (u) => {
          gl.uniform2f(u.uReach, reach / this.width, reach / this.height);
          gl.uniform1f(u.uLevel, Math.log2(reach * 1.2));
          gl.uniform4fv(u.uTouchRect, this.touchRect);
        });
        swap();
      }
    }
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
    this.#pass(final, null, { uSrc: this.src, uAlpha: cur.tex, uFront: front.tex, uBack: back.tex }, (u) => {
      gl.uniform1i(u.uMode, mode);
      gl.uniform1i(u.uView, { result: 0, original: 1, matte: 2 }[view]);
      gl.uniform3fv(u.uKey, key);
      gl.uniform1f(u.uSpill, s.spill / 100);
      gl.uniform1i(u.uClean, s.clean ? 1 : 0);
    });
  }
}
