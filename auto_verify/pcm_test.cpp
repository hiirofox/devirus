#include "pcm.h"
#include <algorithm>
#include <cstdlib>
#include <iostream>

// A non-repeating stereo signal with a known delay, independent of DSP output.
static bool test(int delay, int start, int length, bool flip = false) {
  PcmAlignment pcm;
  auto sample = [](int t) -> PcmAlignment::Frame {
    if (t < 0)
      return {};
    return {uint32_t(t + 1), uint32_t(10000 - t)};
  };
  bool equal = true;
  auto check = [&](auto a, auto b, uint64_t) { equal &= a == b; };
  for (int i = 0; i < length; ++i) {
    auto a = sample(i - start - std::max(0, -delay));
    auto b = sample(i - start - std::max(0, delay));
    if (flip && i == length - 1)
      b[1] ^= 1;
    pcm.push(a, b, check);
  }
  pcm.finish(check);
  const bool inRange = std::abs(delay) <= PcmAlignment::limit;
  const int shift = inRange ? delay : 0;
  if (pcm.shift == shift && equal == (inRange && !flip) &&
      pcm.compared == uint64_t(length - std::abs(shift)))
    return true;
  std::cerr << "delay=" << delay << " shift=" << pcm.shift
            << " compared=" << pcm.compared << " equal=" << equal << '\n';
  return false;
}

int main() {
  for (int delay : {-513, -512, -27, 0, 27, 512, 513})
    if (!test(delay, 2205, 4410))
      return 1;
  return test(27, 0, 80) && test(27, 0, 1200, true) &&
                 test(0, 0, 1200, true) && test(-27, -100, 1200) &&
                 test(0, 2000, 1200)
             ? 0
             : 1;
}
