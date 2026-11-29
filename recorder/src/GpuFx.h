#pragma once
// GPU versions of the heaviest export effects (zoom blur, colour pop, glitch, VHS).
// The frame is uploaded once, every effect runs as a pixel shader, and the result is read back once.
// If anything about the GPU fails, Init/Run return false and the exporter uses the CPU versions instead.
#include <d3d11.h>
#include <d3dcompiler.h>
#include <winrt/base.h>
#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

class GpuFx {
 public:
  enum Kind { Zoom = 0, Pop, Glitch, Chroma, Vhs, KindCount };
  struct Pass {
    Kind kind = Zoom;
    float amt = 0, hue = 0, t = 0, chroma = 0, zst = 0;
    std::vector<std::array<int, 4>> strips;  // glitch: y0, height, offset, colour split
  };

  bool ok() const { return ok_; }
  const std::string& error() const { return err_; }
  std::string adapter;

  bool Init(int w, int h) {
    w_ = w; h_ = h;
    try {
      const D3D_FEATURE_LEVEL want[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
      if (FAILED(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, want, 2,
                                   D3D11_SDK_VERSION, dev_.put(), nullptr, ctx_.put())))
        return Fail("no Direct3D 11 GPU");
      if (auto dx = dev_.try_as<IDXGIDevice>()) {
        winrt::com_ptr<IDXGIAdapter> a;
        DXGI_ADAPTER_DESC d{};
        if (SUCCEEDED(dx->GetAdapter(a.put())) && SUCCEEDED(a->GetDesc(&d))) {
          char buf[256]{};
          WideCharToMultiByte(CP_UTF8, 0, d.Description, -1, buf, sizeof(buf) - 1, nullptr, nullptr);
          adapter = buf;
        }
      }
      // shaders
      winrt::com_ptr<ID3DBlob> vsb;
      if (!Compile("VS", "vs_5_0", vsb)) return false;
      if (FAILED(dev_->CreateVertexShader(vsb->GetBufferPointer(), vsb->GetBufferSize(), nullptr, vs_.put()))) return Fail("vertex shader");
      const char* names[KindCount] = {"PS_Zoom", "PS_Pop", "PS_Glitch", "PS_Chroma", "PS_Vhs"};
      for (int i = 0; i < KindCount; ++i) {
        winrt::com_ptr<ID3DBlob> b;
        if (!Compile(names[i], "ps_5_0", b)) return false;
        if (FAILED(dev_->CreatePixelShader(b->GetBufferPointer(), b->GetBufferSize(), nullptr, ps_[i].put()))) return Fail("pixel shader");
      }
      // two textures to ping-pong between, plus one the CPU can read
      D3D11_TEXTURE2D_DESC td{};
      td.Width = UINT(w); td.Height = UINT(h); td.MipLevels = 1; td.ArraySize = 1;
      td.Format = DXGI_FORMAT_B8G8R8A8_UNORM; td.SampleDesc.Count = 1;
      td.Usage = D3D11_USAGE_DEFAULT; td.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
      for (int i = 0; i < 2; ++i) {
        if (FAILED(dev_->CreateTexture2D(&td, nullptr, tex_[i].put())) ||
            FAILED(dev_->CreateShaderResourceView(tex_[i].get(), nullptr, srv_[i].put())) ||
            FAILED(dev_->CreateRenderTargetView(tex_[i].get(), nullptr, rtv_[i].put())))
          return Fail("textures");
      }
      td.Usage = D3D11_USAGE_STAGING; td.BindFlags = 0; td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
      if (FAILED(dev_->CreateTexture2D(&td, nullptr, staging_.put()))) return Fail("staging texture");
      D3D11_BUFFER_DESC bd{};
      bd.ByteWidth = sizeof(CB); bd.Usage = D3D11_USAGE_DYNAMIC; bd.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
      bd.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
      if (FAILED(dev_->CreateBuffer(&bd, nullptr, cb_.put()))) return Fail("constant buffer");
      ok_ = true;
      return true;
    } catch (...) {
      return Fail("unexpected error");
    }
  }

  // runs the passes on a BGRA top-down frame (w*h*4 bytes) in place. false = do it on the CPU instead.
  bool Run(uint8_t* bits, const std::vector<Pass>& passes) {
    if (!ok_ || passes.empty()) return false;
    ctx_->UpdateSubresource(tex_[0].get(), 0, nullptr, bits, UINT(w_ * 4), 0);
    D3D11_VIEWPORT vp{0, 0, float(w_), float(h_), 0, 1};
    ctx_->RSSetViewports(1, &vp);
    ctx_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    ctx_->IASetInputLayout(nullptr);
    ctx_->VSSetShader(vs_.get(), nullptr, 0);
    ID3D11Buffer* cbs[] = {cb_.get()};
    ctx_->PSSetConstantBuffers(0, 1, cbs);
    int cur = 0;
    for (const auto& p : passes) {
      CB c{};
      c.W = float(w_); c.H = float(h_); c.amt = p.amt; c.t = p.t;
      c.hue = p.hue; c.chroma = p.chroma; c.zst = p.zst;
      c.nStrips = int(std::min<size_t>(p.strips.size(), 16));
      for (int i = 0; i < c.nStrips; ++i) memcpy(c.strips[i], p.strips[i].data(), sizeof(int) * 4);
      D3D11_MAPPED_SUBRESOURCE m{};
      if (FAILED(ctx_->Map(cb_.get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &m))) return Disable("constant buffer map");
      memcpy(m.pData, &c, sizeof(c));
      ctx_->Unmap(cb_.get(), 0);
      ID3D11RenderTargetView* rt[] = {rtv_[1 - cur].get()};
      ctx_->OMSetRenderTargets(1, rt, nullptr);
      ID3D11ShaderResourceView* sr[] = {srv_[cur].get()};
      ctx_->PSSetShaderResources(0, 1, sr);
      ctx_->PSSetShader(ps_[p.kind].get(), nullptr, 0);
      ctx_->Draw(3, 0);
      ID3D11ShaderResourceView* none[] = {nullptr};
      ctx_->PSSetShaderResources(0, 1, none);
      ID3D11RenderTargetView* noRt[] = {nullptr};
      ctx_->OMSetRenderTargets(1, noRt, nullptr);
      cur = 1 - cur;
    }
    ctx_->CopyResource(staging_.get(), tex_[cur].get());
    D3D11_MAPPED_SUBRESOURCE m{};
    if (FAILED(ctx_->Map(staging_.get(), 0, D3D11_MAP_READ, 0, &m))) return Disable("read back");
    for (int y = 0; y < h_; ++y)
      memcpy(bits + size_t(y) * w_ * 4, static_cast<const uint8_t*>(m.pData) + size_t(y) * m.RowPitch, size_t(w_) * 4);
    ctx_->Unmap(staging_.get(), 0);
    ++frames;
    return true;
  }
  int64_t frames = 0;

 private:
  struct CB {
    float W, H, amt, t;
    float hue, chroma, zst, pad0;
    int strips[16][4];
    int nStrips, pad1, pad2, pad3;
  };
  bool Fail(const char* why) { err_ = why; ok_ = false; return false; }
  bool Disable(const char* why) { err_ = std::string("GPU stopped: ") + why; ok_ = false; return false; }
  bool Compile(const char* entry, const char* target, winrt::com_ptr<ID3DBlob>& out) {
    winrt::com_ptr<ID3DBlob> errs;
    const HRESULT hr = D3DCompile(kHlsl, strlen(kHlsl), "GpuFx", nullptr, nullptr, entry, target,
                                  D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, out.put(), errs.put());
    if (FAILED(hr)) {
      err_ = std::string("shader ") + entry + ": " + (errs ? static_cast<const char*>(errs->GetBufferPointer()) : "compile failed");
      ok_ = false;
      return false;
    }
    return true;
  }

  // same maths as the CPU effects in Exporter.cpp (values in 0..255 where the CPU works in bytes)
  static constexpr const char* kHlsl = R"(
Texture2D<float4> src : register(t0);
cbuffer P : register(b0) {
  float W, H, amt, t;
  float hue, chroma, zst, pad0;
  int4 strips[16];
  int nStrips; int3 pad1;
};
float4 VS(uint id : SV_VertexID) : SV_Position {
  float2 uv = float2((id << 1) & 2, id & 2);
  return float4(uv * float2(2, -2) + float2(-1, 1), 0, 1);
}
float3 L(int2 p) { return src.Load(int3(clamp(p, int2(0, 0), int2(int(W) - 1, int(H) - 1)), 0)).rgb; }

float4 PS_Zoom(float4 pos : SV_Position) : SV_Target {
  int2 p = int2(pos.xy);
  float2 c = float2(W, H) * 0.5;
  float3 a = 0;
  [unroll] for (int k = 0; k < 6; k++) a += L(int2(c + (float2(p) - c) * (1 - k * zst)));
  return float4(a / 6, 1);
}

float4 PS_Pop(float4 pos : SV_Position) : SV_Target {
  float3 v = L(int2(pos.xy)) * 255;
  float mx = max(v.r, max(v.g, v.b)), mn = min(v.r, min(v.g, v.b)), c = mx - mn, keep = 0;
  if (c > 25) {
    float h;
    if (mx == v.r) h = 60 * fmod((v.g - v.b) / c + 6, 6);
    else if (mx == v.g) h = 60 * ((v.b - v.r) / c + 2);
    else h = 60 * ((v.r - v.g) / c + 4);
    float d = abs(h - hue);
    d = min(d, 360 - d);
    keep = saturate((45 - d) / 20) * saturate((c - 25) / 40);
  }
  float k = amt * (1 - keep), y = dot(v, float3(0.299, 0.587, 0.114));
  return float4(lerp(v, y.xxx, k) / 255, 1);
}

int wrapX(int x, int w) { return ((x % w) + w) % w; }
float4 PS_Glitch(float4 pos : SV_Position) : SV_Target {
  int2 p = int2(pos.xy);
  int w = int(W);
  float3 o = L(p);
  for (int i = 0; i < nStrips; i++) {
    int4 s = strips[i];
    if (p.y >= s.x && p.y < s.x + s.y) {
      int sx = wrapX(p.x - s.z, w);
      o = float3(L(int2(wrapX(sx + s.w, w), p.y)).r, L(int2(sx, p.y)).g, L(int2(wrapX(sx - s.w, w), p.y)).b);
    }
  }
  return float4(o, 1);
}

float4 PS_Chroma(float4 pos : SV_Position) : SV_Target {
  int2 p = int2(pos.xy);
  float cx = W * 0.5, k = (p.x - cx) / cx * (chroma * W * 0.008);
  float3 o = L(p);
  o.r = L(int2(int(p.x - k), p.y)).r;
  o.b = L(int2(int(p.x + k), p.y)).b;
  return float4(o, 1);
}

float hash(float2 q) { return frac(sin(dot(q, float2(12.9898, 78.233))) * 43758.5453); }
float4 PS_Vhs(float4 pos : SV_Position) : SV_Target {
  int2 p = int2(pos.xy);
  int band = int(fmod(t * 0.35, 1.2) * H) - int(H) / 10;
  bool inBand = p.y >= band && p.y < band + int(H) / 40;
  int wob = int(sin(p.y * 0.045 + t * 9) * amt * W * 0.0025 + (inBand ? amt * W * 0.02 : 0));
  int bleed = 2 + int(amt * W * 0.004);
  float scan = (p.y & 1) ? 1 - 0.28 * amt : 1;
  int sx = clamp(p.x - wob, 0, int(W) - 1);
  float3 o = float3(L(int2(sx + bleed, p.y)).r, L(int2(sx, p.y)).g, L(int2(sx - bleed / 2, p.y)).b) * 255;
  if (inBand) o += floor(hash(float2(p) + t) * 128) * amt - 48 * amt;
  return float4(saturate(o * scan / 255), 1);
}
)";

  int w_ = 0, h_ = 0;
  bool ok_ = false;
  std::string err_;
  winrt::com_ptr<ID3D11Device> dev_;
  winrt::com_ptr<ID3D11DeviceContext> ctx_;
  winrt::com_ptr<ID3D11VertexShader> vs_;
  winrt::com_ptr<ID3D11PixelShader> ps_[KindCount];
  winrt::com_ptr<ID3D11Texture2D> tex_[2], staging_;
  winrt::com_ptr<ID3D11ShaderResourceView> srv_[2];
  winrt::com_ptr<ID3D11RenderTargetView> rtv_[2];
  winrt::com_ptr<ID3D11Buffer> cb_;
};
