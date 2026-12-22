#pragma once
#include <array>
#include <cstdint>
#include <deque>

// A shift is chosen only at the start of a stream. Positive means the JIT
// starts later, so compare native[i] with jit[i + shift].
class PcmAlignment {
public:
  using Frame = std::array<uint32_t, 2>;
  static constexpr int limit = 512;
  int shift = 0;
  uint64_t compared = 0;

  template <class Compare> void push(Frame a, Frame j, Compare compare) {
    if (!locked && native.empty()) {
      // Common leading silence is identical for every viable onset offset.
      if (a == Frame{} && j == Frame{}) {
        compare(a, j, compared++);
        return;
      }
      if (a == j)
        locked = true;
    }
    if (locked && shift == 0) {
      compare(a, j, compared++);
      return;
    }
    native.push_back(a);
    jit.push_back(j);
    if (!locked && native.size() >= limit + probe)
      choose();
    drain(compare);
  }

  template <class Compare> void finish(Compare compare) {
    if (!locked && !native.empty())
      choose();
    drain(compare);
  }

private:
  static constexpr int probe = 64;
  std::deque<Frame> native, jit;
  bool locked = false;
  void choose() {
    locked = true;
    if (native.front() == Frame{} || jit.front() == Frame{}) {
      auto &late = native.front() == Frame{} ? native : jit;
      int d = 0;
      while (d < int(late.size()) && late[d] == Frame{})
        ++d;
      if (d <= limit && d < int(late.size())) {
        shift = native.front() == Frame{} ? -d : d;
        while (d-- > 0)
          late.pop_front();
      }
      return;
    }
    // If both streams started in common silence, the simultaneous onset
    // fixes the offset at zero. Only an already-playing capture can clip
    // a non-silent prefix. Require a bit-identical probe for that case.
    if (compared)
      return;
    for (int d = 1; d <= limit && d < int(native.size()); ++d) {
      for (int delta : {d, -d}) {
        auto &early = delta > 0 ? native : jit;
        auto &late = delta > 0 ? jit : native;
        int i = 0;
        while (i < probe && d + i < int(late.size()) && early[i] == late[d + i])
          ++i;
        if (i == probe) {
          shift = delta;
          for (int k = 0; k < d; ++k)
            late.pop_front();
          return;
        }
      }
    }
  }
  template <class Compare> void drain(Compare compare) {
    while (locked && !native.empty() && !jit.empty()) {
      compare(native.front(), jit.front(), compared++);
      native.pop_front();
      jit.pop_front();
    }
  }
};
