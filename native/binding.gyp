{
  "targets": [
    {
      "target_name": "fftaddon",
      "sources": ["fft.cpp"],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      "dependencies": [
        "<!(node -p \"require('node-addon-api').gyp\")"
      ],
      "cflags_cc": ["-O3", "-std=c++17", "-fexceptions"],
      "defines": ["NAPI_CPP_EXCEPTIONS"]
    }
  ]
}
