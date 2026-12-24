// The carved CP as a solid object. The mesh carries the chipped shape; the stone's grain is grown on the visitor's own
// graphics chip from the same recipe that drew the picture, then every pixel is shaded and drawn as engraving lines.
export interface StoneState {
  /** Where the middle of the stone sits on screen, and pixels per unit there (the letters are 559 units tall). */
  cx: number; cy: number; k: number;
  /** How far off to the side the viewer is looking, so it can stand to the right of the picture with the right perspective. */
  lookX: number; lookY: number;
  /** Radians. */ yaw: number; pitch: number;
  /** 0 together, 1 apart. */ split: number; /** 0 to 1: the P burns. */ burn: number;
}
const NOISE = `
uint h2(int x,int y){uint h=uint(x)*374761393u+uint(y)*668265263u;h=(h^(h>>13))*1274126177u;return h^(h>>16);}
float r2(int x,int y){return float(h2(x,y)&0xffffffu)/16777215.;}
float ns(vec2 p){ivec2 i=ivec2(floor(p));vec2 u=p-floor(p);u=u*u*(3.-2.*u);float a=r2(i.x,i.y),b=r2(i.x+1,i.y),c=r2(i.x,i.y+1),d=r2(i.x+1,i.y+1);return a+(b-a)*u.x+(c-a)*u.y+(a-b-c+d)*u.x*u.y;}
float fb(vec2 p,int o){float r=0.,a=.5;for(int i=0;i<o;i++){r+=a*ns(p);p=vec2(p.x*1.63+p.y*1.16+11.3,p.y*1.63-p.x*1.16+5.7);a*=.5;}return r;}`;
const BAKE_V = `#version 300 es
in vec2 a;out vec2 q;void main(){q=a*.5+.5;gl_Position=vec4(a,0,1);}`;
const BAKE_F = `#version 300 es
precision highp float;precision highp int;in vec2 q;out vec4 o;${NOISE}
float ridge(vec2 p,int o){float s=0.,a=.5,w=1.;for(int i=0;i<o;i++){float n=1.-abs(2.*ns(p)-1.);n*=n;s+=a*n*w;w=min(1.,n*1.7);a*=.5;p=vec2(p.x*1.62+p.y*1.17+3.1,p.y*1.62-p.x*1.17+7.7);}return s;}
float facet(vec2 P,int sd,float tilt,out float e){int I=int(floor(P.x)),J=int(floor(P.y));float a=1e9,b=1e9,hv=0.;for(int j=-1;j<2;j++)for(int i=-1;i<2;i++){int p=I+i+sd*17,r=J+j-sd*31;vec2 c=vec2(float(I+i)+r2(p,r),float(J+j)+r2(p+5000,r)),v=P-c;float d=dot(v,v);if(d<a){b=a;a=d;hv=r2(p,r+5000)*.5+tilt*(v.x*(r2(p+900,r+77)-.5)+v.y*(r2(p+77,r+900)-.5));}else if(d<b)b=d;}e=sqrt(b)-sqrt(a);return hv;}
float rock(vec2 p,out float cr){vec2 w=p+(vec2(fb(p*.013,2),fb(p*.013+vec2(40,0),2))-.37)*44.+(vec2(fb(p*.12,2),fb(p*.12+vec2(9,0),2))-.37)*6.;float u=w.x*.8-w.y*.6,v=w.x*.6+w.y*.8,e;float a=facet(vec2(u*.0085,v*.0195),21,1.6,cr),b=facet(vec2(u*.027,v*.052),31,1.6,e);return a*30.+b*7.5+ridge(vec2(u*.009,v*.022),5)*13.+fb(p*.09,5)*7.;}
void main(){vec2 p=vec2(340.+q.x*560.,310.+q.y*600.);float c,z;float h=rock(p,c),hu=(rock(p+vec2(1.2,0),z)-h)/1.2,hv=(rock(p+vec2(0,1.2),z)-h)/1.2;float k=(1.-smoothstep(0.,.035,c))*smoothstep(.33,.58,fb(p*.02,2));o=vec4(hu/8.+.5,hv/8.+.5,k,h/64.);}`;
const WHEN = `float when(vec3 p){float g=1.-((p.y+280.)/560.*.74+p.x/251.*.26);return clamp(g*.74+(fb(p.xy*.016+p.z*.02+3.,4)-.2)*.62,0.02,1.);}
float front(float b){return b*1.16-.08;}`;
const COMMON = `uniform vec4 uView;uniform vec4 uLook;uniform vec4 uTurn;uniform vec3 uPart;uniform float uBurn;
void place(vec3 q,out vec3 P,out mat3 R){float y=uTurn.x+uPart.y,c=cos(y),s=sin(y),cp=cos(uTurn.y),sp=sin(uTurn.y),c0=cos(uTurn.x),s0=sin(uTurn.x);
 mat3 Y=mat3(c,0,s, 0,-1,0, -s,0,c),X=mat3(1,0,0, 0,cp,sp, 0,-sp,cp);R=X*Y;P=R*(q-vec3(uPart.x,0,0))+X*vec3(uPart.x*c0,0,uPart.x*s0)+vec3(uPart.z,0,0);}
vec4 shot(vec3 P){float Z=uLook.z+P.z;vec2 s=(uLook.xy*uLook.z+P.xy)/Z-uLook.xy;vec2 px=uView.xy+vec2(s.x,-s.y)*uLook.z*uLook.w;vec2 n=vec2(px.x/uView.z*2.-1.,1.-px.y/uView.w*2.);return vec4(n*Z,((Z-uLook.z)/700.)*Z,Z);}`;
const V = `#version 300 es
precision highp float;precision highp int;layout(location=0) in vec3 aP;layout(location=1) in vec3 aN;layout(location=2) in float aA;${COMMON}
out vec3 q;out vec3 n;out float ao;flat out mat3 R;void main(){q=aP/32.;n=aN;ao=aA;vec3 P;mat3 r;place(q,P,r);R=r;gl_Position=shot(P);}`;
const F = `#version 300 es
precision highp float;precision highp int;precision highp sampler2D;in vec3 q;in vec3 n;in float ao;flat in mat3 R;out vec4 o;uniform sampler2D uRock;uniform float uGap;uniform float uBurn;${NOISE}${WHEN}
vec3 ramp(float D){vec3 c[5]=vec3[5](vec3(242,239,231),vec3(201,211,196),vec3(127,155,136),vec3(58,98,78),vec3(15,48,37));float p=clamp(D,0.,1.)*4.;int k=min(3,int(p));return mix(c[k],c[k+1],p-float(k))/255.;}
float hatch(float a,float w){float e=max(fwidth(a),1e-4);float t=abs(fract(a)-.5)*2.;float k=(1.-smoothstep(w-e*1.3,w+e*1.3,t))*clamp(w/e,0.,1.);return mix(k,w,smoothstep(.45,.9,e));}
void main(){float hot=0.,ch=0.;if(uBurn>0.){float d=when(q)-front(uBurn);if(d<0.)discard;hot=1.-smoothstep(.0,.022,d);ch=1.-smoothstep(.01,.12,d);}
 if(!gl_FrontFacing){float g=ns(q.xy*.09+q.z*.07);o=vec4(mix(vec3(.05,.13,.10),vec3(.62,.25,.09),smoothstep(.62,.95,g)*.8+hot),1);return;}
 vec3 m=normalize(n);vec2 uv;bool F=abs(m.z)>.6,S=!F&&abs(m.x)>.55;uv=F?q.xy+vec2(627,615):S?vec2(q.z+520.,q.y+615.):vec2(q.x+627.,q.z*1.3+600.);
 vec4 t=texture(uRock,vec2((uv.x-340.)/560.,(uv.y-310.)/600.));vec2 b=(t.xy-.5)*8.*.78;float h=t.w*64.;
 vec3 g=m;if(F){g.x-=b.x;g.y-=b.y;}else if(S){g.z-=b.x;g.y-=b.y;}else{g.x-=b.x;g.z-=b.y;}g=normalize(g);
 vec3 N=R*g,N0=R*m;vec3 L=normalize(vec3(-.5,.62,-.6));float s=smoothstep(.25,.85,ao);float d=max(0.,dot(N,L));
 float amb=.10+.13*(N.y*.5+.5)-.04*N.z;float D=1.-min(1.,amb+pow(d,1.25)*s*.92);D+=.30*t.z;if(dot(N0,L)<.12&&!F)D=.26+D*.74;
 float edge=smoothstep(.62,.8,abs(m.z))*(1.-smoothstep(.93,.99,abs(m.z)));if(d>.2)D-=.12*edge;D=clamp(D,0.,1.);
 float A=F?uv.x*.36+uv.y*.93+h*.62:uv.x*.22+uv.y*.97+h*.4,B=F?uv.x*.9-uv.y*.43+h*.35:uv.x*.97-uv.y*.2+h*.3;
 float j=(fb(uv*.055,2)-.37)*.7,br=fb(uv*.15,2)-.37;float w1=clamp(D-.06,0.,1.)*smoothstep(.02,.26,D-br*.45-.06),w2=clamp((D-.45)*1.25,0.,1.);
 float i=max(hatch(A/uGap+j,w1),hatch(B/(uGap*1.1)-j,w2));float O=mix(D*.46+.01+(ns(uv*1.1)-.5)*.035,clamp(.30+D*.78,0.,1.),i);
 vec3 c=ramp(O);c=mix(c,vec3(.05,.12,.09),ch*.75);c=mix(c,mix(vec3(.65,.27,.10),vec3(.98,.70,.36),smoothstep(.4,1.,hot)),smoothstep(0.,.45,hot));o=vec4(c,1);}`;
const PV = `#version 300 es
precision highp float;precision highp int;layout(location=0) in vec3 aP;${COMMON}${NOISE}${WHEN}
out float a;out float heat;void main(){int id=gl_VertexID;float s=r2(id,3),s2=r2(id,7),s3=r2(id,11);vec3 q=aP/32.;float t=(front(uBurn)-when(q))/(.16+.24*s);a=0.;heat=0.;gl_Position=vec4(9,9,9,1);gl_PointSize=1.;if(uBurn<=0.||t<=0.||t>=1.||s3>.62)return;
 vec3 P;mat3 r;place(q,P,r);P+=vec3((40.+90.*s2)*t+sin(s*40.+t*5.)*22.*t,(60.+260.*s)*t*t+20.*t,-60.*(s2-.5)*t);gl_Position=shot(P);gl_PointSize=max(1.,uLook.w*uTurn.z*(9.*s*s+2.6)*(1.-t*.7));a=1.-t*t;heat=1.-smoothstep(.05,.42,t);}`;
const PF = `#version 300 es
precision highp float;in float a;in float heat;out vec4 o;void main(){vec2 p=gl_PointCoord-.5;if(a<=0.||abs(p.x)*1.2+abs(p.y)>.5)discard;vec3 c=mix(vec3(.38,.47,.41),vec3(.80,.36,.13),heat);o=vec4(c*a,a);}`;

export class Stone3D {
  private parts: { vao: WebGLVertexArrayObject; tris: number; verts: number }[] = []; private solid!: WebGLProgram; private dust!: WebGLProgram; private rock!: WebGLTexture; private loc = new Map<string, WebGLUniformLocation | null>();
  private constructor(readonly canvas: HTMLCanvasElement, private gl: WebGL2RenderingContext) {}
  /** Null when this browser cannot do it; the still picture stays in place then. */
  static async make(canvas: HTMLCanvasElement, src = '/stone.bin'): Promise<Stone3D | null> {
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: true, premultipliedAlpha: true, powerPreference: 'high-performance' }); if (!gl) return null;
    try { const r = await fetch(src); if (!r.ok) return null; const s = new Stone3D(canvas, gl); s.build(await r.arrayBuffer()); return gl.getError() === gl.NO_ERROR ? s : null; } catch (e) { console.warn('3D stone unavailable', e); return null; }
  }
  private program(v: string, f: string) { const { gl } = this; const p = gl.createProgram()!; for (const [t, s] of [[gl.VERTEX_SHADER, v], [gl.FRAGMENT_SHADER, f]] as const) { const h = gl.createShader(t)!; gl.shaderSource(h, s); gl.compileShader(h); if (!gl.getShaderParameter(h, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(h) ?? 'shader'); gl.attachShader(p, h); } gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? 'link'); return p; }
  private build(buf: ArrayBuffer) {
    const { gl } = this; let at = 0; const head = new DataView(buf);
    for (let n = 0; n < 2; n++) {
      const verts = head.getUint32(at, true), idx = head.getUint32(at + 4, true); at += 8; const vao = gl.createVertexArray()!; gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array(buf, at, verts * 12), gl.STATIC_DRAW); at += verts * 12; gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint8Array(buf, at, idx * 2), gl.STATIC_DRAW); at += idx * 2; at += (4 - (at % 4)) % 4;
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.SHORT, false, 12, 0); gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.BYTE, true, 12, 8); gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 1, gl.UNSIGNED_BYTE, true, 12, 11); this.parts.push({ vao, tris: idx, verts });
    }
    const S = 1024; const bake = this.program(BAKE_V, BAKE_F); this.rock = gl.createTexture()!; gl.bindTexture(gl.TEXTURE_2D, this.rock); gl.texStorage2D(gl.TEXTURE_2D, 11, gl.RGBA8, S, S); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
    const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.rock, 0); const vao = gl.createVertexArray(); gl.bindVertexArray(vao); gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW); const a = gl.getAttribLocation(bake, 'a'); gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0); gl.viewport(0, 0, S, S); gl.useProgram(bake); gl.drawArrays(gl.TRIANGLES, 0, 3); gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteFramebuffer(fb); gl.deleteProgram(bake); gl.generateMipmap(gl.TEXTURE_2D);
    this.solid = this.program(V, F); this.dust = this.program(PV, PF);
  }
  private u(p: WebGLProgram, n: string) { const k = (p === this.solid ? 's' : 'd') + n; if (!this.loc.has(k)) this.loc.set(k, this.gl.getUniformLocation(p, n)); return this.loc.get(k)!; }
  draw(s: StoneState) {
    const { gl, canvas } = this; const w = canvas.clientWidth, h = canvas.clientHeight, dpr = Math.min(2, devicePixelRatio || 1); const W = Math.round(w * dpr), H = Math.round(h * dpr); if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    gl.viewport(0, 0, W, H); gl.clearColor(0, 0, 0, 0); gl.clearDepth(1); gl.enable(gl.DEPTH_TEST); gl.depthMask(true); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT); gl.disable(gl.BLEND); gl.disable(gl.CULL_FACE); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.rock);
    const set = (p: WebGLProgram, side: number) => { gl.useProgram(p); gl.uniform4f(this.u(p, 'uView'), s.cx, s.cy, w, h); gl.uniform4f(this.u(p, 'uLook'), s.lookX, s.lookY, 1302, s.k); gl.uniform4f(this.u(p, 'uTurn'), s.yaw, s.pitch, dpr, 0); gl.uniform3f(this.u(p, 'uPart'), side * 131, (side > 0 ? 0.24 : -0.34) * s.split, side * 160 * s.split); gl.uniform1f(this.u(p, 'uBurn'), side > 0 ? s.burn : 0); };
    [-1, 1].forEach((side, i) => { if (side > 0 && s.burn >= 1) return; set(this.solid, side); gl.uniform1i(this.u(this.solid, 'uRock'), 0); gl.uniform1f(this.u(this.solid, 'uGap'), Math.max(3.1, 3.3 / (s.k * dpr))); gl.bindVertexArray(this.parts[i].vao); gl.drawElements(gl.TRIANGLES, this.parts[i].tris, gl.UNSIGNED_SHORT, 0); });
    if (s.burn > 0) { set(this.dust, 1); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false); gl.bindVertexArray(this.parts[1].vao); gl.drawArrays(gl.POINTS, 0, this.parts[1].verts); gl.depthMask(true); }
  }
  dispose() { this.gl.getExtension('WEBGL_lose_context')?.loseContext(); }
}
