// WebGL reframing renderer. Modes: 0=flat crop/zoom/pan, 1=360 equirect->perspective, 2=ultra-wide pan.
const VERT = `attribute vec2 p; varying vec2 vUv;
void main(){ vUv = p*0.5+0.5; gl_Position = vec4(p,0.,1.); }`;
const FRAG = `precision highp float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform int uMode;
uniform float uYaw, uPitch, uFov, uPanX, uPanY, uZoom, uCanvasAspect, uVideoAspect;
const float PI = 3.141592653589793;
void main(){
  vec2 uv;
  if(uMode == 1){
    // Perspective ray through this pixel, rotated by yaw/pitch, sampled on the sphere.
    vec2 ndc = vUv*2.0-1.0;
    float tanHalf = tan(uFov*0.5);
    vec3 ray = normalize(vec3(ndc.x*uCanvasAspect*tanHalf, ndc.y*tanHalf, -1.0));
    float cy=cos(uYaw), sy=sin(uYaw), cp=cos(uPitch), sp=sin(uPitch);
    ray = vec3(cy*ray.x - sy*ray.z, ray.y, sy*ray.x + cy*ray.z);       // yaw
    ray = vec3(ray.x, cp*ray.y - sp*ray.z, sp*ray.y + cp*ray.z);       // pitch
    float lon = atan(ray.x, -ray.z);
    float lat = asin(clamp(ray.y,-1.0,1.0));
    uv = vec2(lon/(2.0*PI)+0.5, 0.5 - lat/PI);
  } else {
    // Cover-fit crop window: zoom shrinks the window, pan moves it.
    float winH = 1.0/uZoom;
    float winW = winH * (uCanvasAspect/uVideoAspect);
    if(winW > 1.0/uZoom){ winW = 1.0/uZoom; winH = winW * (uVideoAspect/uCanvasAspect); }
    vec2 center = vec2(0.5 + uPanX*(0.5-winW*0.5), 0.5 + uPanY*(0.5-winH*0.5));
    uv = center + (vUv-0.5)*vec2(winW, winH);
    uv.y = 1.0-uv.y; // texture uploaded unflipped (v=0 is image top); flip for flat modes
  }
  // 360 mode: uv.y already in image-top-origin coordinates, no flip.
  gl_FragColor = texture2D(uTex, clamp(uv, 0.001, 0.999));
}`;

export class Reframer {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl', { preserveDrawingBuffer: true });
    if (!gl) throw new Error('此瀏覽器不支援 WebGL');
    this.gl = gl;
    const compile = (type, src) => {
      const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
      return sh;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog); gl.useProgram(prog);
    this.u = {};
    for (const name of ['uMode','uYaw','uPitch','uFov','uPanX','uPanY','uZoom','uCanvasAspect','uVideoAspect'])
      this.u[name] = gl.getUniformLocation(prog, name);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    // 1x1 placeholder so the shader is valid before a video loads.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([30,30,36,255]));
  }
  /** params: {mode, yawDeg, pitchDeg, fovDeg, panX, panY, zoom} */
  draw(video, params) {
    const gl = this.gl;
    if (video && video.readyState >= 2 && video.videoWidth) {
      try {
        gl.bindTexture(gl.TEXTURE_2D, this.tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      } catch (e) {
        throw new Error('無法讀取影片像素（多半是跨來源 CORS 限制）。請改用本機檔案，或使用允許 CORS 的直連影片網址。');
      }
    }
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    const rad = Math.PI / 180;
    gl.uniform1i(this.u.uMode, params.mode);
    gl.uniform1f(this.u.uYaw, params.yawDeg * rad);
    gl.uniform1f(this.u.uPitch, params.pitchDeg * rad);
    gl.uniform1f(this.u.uFov, params.fovDeg * rad);
    gl.uniform1f(this.u.uPanX, params.panX);
    gl.uniform1f(this.u.uPanY, params.panY);
    gl.uniform1f(this.u.uZoom, Math.max(1, params.zoom));
    gl.uniform1f(this.u.uCanvasAspect, this.canvas.width / this.canvas.height);
    gl.uniform1f(this.u.uVideoAspect, video?.videoWidth ? video.videoWidth / video.videoHeight : 16 / 9);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
