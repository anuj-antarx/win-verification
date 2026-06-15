#include <napi.h>
#include <vector>
#include <complex>
#include <cmath>
#include <algorithm>
#include "data-defs.h"

using namespace std;

typedef complex<double> cd;
const double PI = acos(-1);

// ---------------------------------------------------------------------------
// FFT
// ---------------------------------------------------------------------------

static int nextPowerOf2(int n) {
    int p = 1;
    while (p < n) p <<= 1;
    return p;
}

static void fft(vector<cd>& a, bool invert) {
    int n = a.size();

    for (int i = 1, j = 0; i < n; i++) {
        int bit = n >> 1;
        for (; j & bit; bit >>= 1)
            j ^= bit;
        j |= bit;
        if (i < j)
            swap(a[i], a[j]);
    }

    for (int len = 2; len <= n; len <<= 1) {
        double ang = 2 * PI / len * (invert ? -1 : 1);
        cd wlen(cos(ang), sin(ang));

        for (int i = 0; i < n; i += len) {
            cd w(1);
            for (int j = 0; j < len / 2; j++) {
                cd u = a[i + j];
                cd v = a[i + j + len / 2] * w;
                a[i + j]           = u + v;
                a[i + j + len / 2] = u - v;
                w *= wlen;
            }
        }
    }

    if (invert) {
        for (int i = 0; i < n; i++)
            a[i] /= n;
    }
}

// ---------------------------------------------------------------------------
// Downsampling
// ---------------------------------------------------------------------------

/**
 * Halve the distribution by one step of 2x decimation.
 *
 * Each odd-indexed bin's mass is split equally to its left and right
 * even-indexed neighbours before the odd bins are dropped.  This preserves
 * total probability mass and keeps the distribution shape smooth.
 *
 * Output resolution = input resolution * 2.
 */
static vector<double> downsample(const vector<double>& input) {
    int n = input.size();

    vector<double> tmp(input);

    for (int i = 1; i < n; i += 2) {
        double half = tmp[i] / 2.0;
        tmp[i - 1] += half;
        if (i + 1 < n)
            tmp[i + 1] += half;
    }

    int outSize = (n + 1) / 2;
    vector<double> output(outSize);
    for (int i = 0; i < outSize; i++)
        output[i] = tmp[i * 2];

    return output;
}

/**
 * Align a distribution to a coarser target resolution by repeated 2x
 * downsampling.  Called before convolution when the two inputs have
 * different resolutions so their bins represent the same value range.
 */
static vector<double> alignResolution(const vector<double>& prob, double resolution, double target) {
    vector<double> result = prob;
    double cur = resolution;

    const double EPS = 1e-9;
    while (cur < target - EPS) {
        result = downsample(result);
        cur *= 2.0;
    }

    return result;
}

// ---------------------------------------------------------------------------
// NAPI entry point
// ---------------------------------------------------------------------------

/**
 * JS signature:
 *   convolve(
 *     a:       { prob: number[], resolution?: number },
 *     b:       { prob: number[], resolution?: number },
 *     maxSize: number
 *   ): { prob: Float64Array, resolution: number }
 *
 * If the two inputs have different resolutions the finer one is aligned to
 * the coarser before convolution (same algorithm as the reference script).
 *
 * The result is downsampled in C++ by repeated 2x halving until it fits
 * within maxSize bins, doubling the resolution each pass.  The Float64Array
 * returned to V8 therefore never exceeds maxSize elements.
 *
 * The support array is omitted — the caller reconstructs it as i * resolution.
 */
static Napi::Value Convolve(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();

    if (info.Length() < 3 || !info[0].IsObject() || !info[1].IsObject() || !info[2].IsNumber()) {
        Napi::TypeError::New(env, "Expected two distribution objects and a maxSize number").ThrowAsJavaScriptException();
        return env.Null();
    }

    const int maxSize = info[2].As<Napi::Number>().Int32Value();
    if (maxSize <= 0) {
        Napi::RangeError::New(env, "maxSize must be > 0").ThrowAsJavaScriptException();
        return env.Null();
    }

    auto extractDist = [&](Napi::Value val) -> pair<vector<double>, double> {
        Napi::Object obj = val.As<Napi::Object>();

        if (!obj.Has("prob") || !obj.Get("prob").IsArray()) {
            Napi::TypeError::New(env, "Distribution must have a 'prob' array").ThrowAsJavaScriptException();
            return {{}, 0.1};
        }

        Napi::Array arr = obj.Get("prob").As<Napi::Array>();
        vector<double> prob(arr.Length());
        for (uint32_t i = 0; i < arr.Length(); ++i) {
            prob[i] = arr.Get(i).As<Napi::Number>().DoubleValue();
        }

        double resolution = 0.1;
        if (obj.Has("resolution") && obj.Get("resolution").IsNumber()) {
            resolution = obj.Get("resolution").As<Napi::Number>().DoubleValue();
        }

        return {prob, resolution};
    };

    auto [probA, resA] = extractDist(info[0]);
    auto [probB, resB] = extractDist(info[1]);

    if (env.IsExceptionPending()) return env.Null();

    if (probA.empty() || probB.empty()) {
        Napi::RangeError::New(env, "Distribution prob arrays must not be empty").ThrowAsJavaScriptException();
        return env.Null();
    }

    // Align the finer-resolution input to the coarser before convolving so
    // that every bin index represents the same value range in both arrays.
    const double EPS = 1e-9;
    if (resA < resB - EPS) {
        probA = alignResolution(probA, resA, resB);
        resA  = resB;
    } else if (resB < resA - EPS) {
        probB = alignResolution(probB, resB, resA);
        resB  = resA;
    }

    double resolution = resA; // both are equal now

    // FFT convolution
    int n1 = probA.size();
    int n2 = probB.size();
    int resultSize = n1 + n2 - 1;
    int fftSize = nextPowerOf2(resultSize);

    vector<cd> fa(fftSize, 0.0), fb(fftSize, 0.0);
    for (int i = 0; i < n1; i++) fa[i] = probA[i];
    for (int i = 0; i < n2; i++) fb[i] = probB[i];

    fft(fa, false);
    fft(fb, false);

    for (int i = 0; i < fftSize; i++) fa[i] *= fb[i];

    fft(fa, true);

    // Collect only the valid result bins (drop FFT padding) and clamp
    // negative values that arise from floating-point noise.
    vector<double> output(resultSize);
    for (int i = 0; i < resultSize; i++) {
        output[i] = max(0.0, fa[i].real());
    }

    // Downsample by repeated 2x halving until the result fits in maxSize bins.
    // Each pass doubles the resolution to keep support values correct.
    while (resultSize > maxSize) {
        output     = downsample(output);
        resultSize = (resultSize + 1) / 2;
        resolution *= 2.0;
    }

    // Build and return JS result
    Napi::Object result = Napi::Object::New(env);

    Napi::Float64Array probOut    = Napi::Float64Array::New(env, resultSize);
    Napi::Float64Array supportOut = Napi::Float64Array::New(env, resultSize);

    const double factor = pow(10.0, 1); // 1 decimal place
    for (int i = 0; i < resultSize; i++) {
        probOut[i]    = output[i];
        supportOut[i] = round(static_cast<double>(i) * resolution * factor) / factor;
    }

    result.Set("prob",       probOut);
    result.Set("support",    supportOut);
    result.Set("resolution", Napi::Number::New(env, resolution));

    return result;
}

// ---------------------------------------------------------------------------
// Module registration
// ---------------------------------------------------------------------------

static Napi::Object Init(Napi::Env env, Napi::Object exports) {
    exports.Set("convolve", Napi::Function::New(env, Convolve));
    return exports;
}

NODE_API_MODULE(fftaddon, Init)
