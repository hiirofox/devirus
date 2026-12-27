#include "virus_abi.h"
#include "virus_presets.h"
#define NOMINMAX
#include <chrono>
#include <cmath>
#include <iostream>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <vector>
#include <windows.h>

using Clock = std::chrono::steady_clock;
constexpr unsigned rate = 44100, block = 441;

static double cpuSeconds() {
  FILETIME start, end, kernel, user;
  if (!GetProcessTimes(GetCurrentProcess(), &start, &end, &kernel, &user))
    throw std::runtime_error("GetProcessTimes failed");
  auto ticks = [](FILETIME t) {
    return (uint64_t(t.dwHighDateTime) << 32) | t.dwLowDateTime;
  };
  return double(ticks(kernel) + ticks(user)) * 1e-7;
}

// The controller sends a complete slice before timing starts. P = preset,
// M = three MIDI bytes, B = render frames. No process IO during rendering.
struct Event {
  char op;
  int a, b = 0, c = 0;
};

int main() try {
  VirusConfig config{VIRUS_ABI_VERSION, rate, block, 0, nullptr};
  std::unique_ptr<VirusInstance, decltype(&VirusClose)> v(VirusInit(&config),
                                                          VirusClose);
  if (!v)
    throw std::runtime_error("VirusInit failed");
  std::cout << VIRUS_PRESET_COUNT << std::endl;
  double wall = 0, cpuStart = 0, energy = 0;
  uint64_t frames = 0, active = 0;
  int preset = -1;
  std::string line;
  while (std::getline(std::cin, line)) {
    if (line == "start") {
      wall = energy = 0;
      frames = active = 0;
      cpuStart = cpuSeconds();
      std::cout << "ready" << std::endl;
      continue;
    }
    std::istringstream in(line);
    std::vector<Event> events;
    Event e{};
    while (in >> e.op) {
      if (!(in >> e.a) || (e.op == 'M' && !(in >> e.b >> e.c)))
        throw std::runtime_error("invalid event");
      events.push_back(e);
    }
    const auto begin = Clock::now();
    for (const auto &event : events) {
      int rc;
      const int n = event.a;
      if (event.op == 'P' && n >= 0 && n < VIRUS_PRESET_COUNT) {
        preset = n;
        const auto &p = virus_presets[n];
        rc = VirusLoadParams(v.get(), p.data, p.size);
      } else if (event.op == 'M') {
        uint8_t bytes[] = {uint8_t(n), uint8_t(event.b), uint8_t(event.c)};
        rc = VirusProcessMidi(v.get(), bytes, 3);
      } else if (event.op == 'B' && n > 0 && n <= int(block)) {
        float l[block], r[block];
        rc = VirusProcessBlock(v.get(), l, r, n);
        if (!rc) {
          for (int i = 0; i < n; ++i) {
            active += l[i] != 0 || r[i] != 0;
            energy += double(l[i]) * l[i] + double(r[i]) * r[i];
          }
          frames += n;
        }
      } else
        throw std::runtime_error("invalid command");
      if (rc) {
        std::cerr << "preset=" << preset << " frame=" << frames
                  << " op=" << event.op << " ABI error=" << rc;
#ifdef BENCH_NATIVE_DIAGNOSTICS
        VirusDiagnostics diag{};
        if (rc == VIRUS_ERR_DSP && VirusGetDiagnostics(v.get(), &diag) == VIRUS_OK)
          std::cerr << " pc=" << diag.pc << " (0x" << std::hex << diag.pc << std::dec << ")";
#endif
        std::cerr << '\n';
        return 1;
      }
    }
    wall += std::chrono::duration<double>(Clock::now() - begin).count();
    if (!frames || !std::isfinite(energy))
      throw std::runtime_error("invalid PCM");
    std::cout.precision(12);
    std::cout << frames << ' ' << active << ' '
              << std::sqrt(energy / (2 * frames)) << ' ' << wall << ' '
              << cpuSeconds() - cpuStart << std::endl;
  }
  return 0;
} catch (const std::exception &e) {
  std::cerr << e.what() << '\n';
  return 1;
}
