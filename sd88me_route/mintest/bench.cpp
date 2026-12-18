#include "route_tools.h"
#include "virus_presets.h"

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <memory>
#include <vector>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#endif

namespace {
constexpr unsigned rate = 44100;
constexpr unsigned block = 441;
using Clock = std::chrono::steady_clock;

double processCpuSeconds() {
#ifdef _WIN32
    FILETIME creation, exitTime, kernel, user;
    if (!GetProcessTimes(GetCurrentProcess(), &creation, &exitTime, &kernel, &user))
        std::exit(9);
    const auto ticks = [](FILETIME t) { return (uint64_t(t.dwHighDateTime) << 32) | t.dwLowDateTime; };
    return double(ticks(kernel) + ticks(user)) * 1e-7;
#else
    return double(std::clock()) / CLOCKS_PER_SEC;
#endif
}

int check(int error, const char *operation) {
    if (error) std::fprintf(stderr, "%s failed (%d)\n", operation, error);
    return error;
}
}

int main(int argc, char **argv) {
    const int seconds = argc > 1 ? std::atoi(argv[1]) : 6;
    const unsigned presetOffset = argc > 2 ? std::strtoul(argv[2], nullptr, 10) : 0;
    if (seconds < 1 || seconds > 120 || presetOffset >= VIRUS_PRESET_COUNT) return 2;
    const char *pcmPath = argc > 3 ? argv[3] : nullptr;
    std::vector<float> pcm(size_t(seconds) * rate * 2);
#ifdef DSP56K_RECOMP_DISCOVERY
    if (argc < 6 || argc > 7) return 2;
    const bool stress = argc == 7 && std::strcmp(argv[6], "stress") == 0;
    routeStartDiscovery();
#else
    const bool stress = argc > 4 && std::strcmp(argv[4], "stress") == 0;
#endif
    const VirusConfig config{VIRUS_ABI_VERSION, rate, block, 0, nullptr};
    const auto initStart = Clock::now();
    const std::unique_ptr<VirusInstance, decltype(&VirusClose)> virus(VirusInit(&config), VirusClose);
    if (!virus) return check(1, "VirusInit");
    const auto initEnd = Clock::now();
    float left[block], right[block];
    unsigned midiNote = 60;
    unsigned heldNote = 0;
    unsigned presetLoads = 0, midiMessages = 0;
    const auto startCpu = processCpuSeconds();
    const auto startWall = Clock::now();
    for (int i = 0; i < seconds * 100; ++i) {
        const unsigned period = stress ? 20 : 100;
        const unsigned beat = unsigned(i) % period;
        if (beat == 0) {
            const auto& preset = virus_presets[(presetOffset + unsigned(i) / period * 7) % VIRUS_PRESET_COUNT];
            if (check(VirusLoadParams(virus.get(), preset.data, preset.size), "VirusLoadParams")) return 3;
            ++presetLoads;
            midiNote = 48 + unsigned(i) / period % 12;
        }
        if (stress && i % 3 == 1) {
            const auto note = uint8_t(48 + unsigned(i) / 3 % 24);
            const uint8_t midi[] = {0x80, uint8_t(heldNote), 0, 0x90, note, 96,
                                    0xb0, 1, uint8_t((i * 7) & 127), 0xb0, 74, uint8_t((i * 3) & 127)};
            if (check(VirusProcessMidi(virus.get(), midi, sizeof midi), "VirusProcessMidi")) return 3;
            heldNote = note;
            midiMessages += 4;
        } else if (!stress && (beat == 10 || beat == 75)) {
            const auto command = uint8_t(beat == 10 ? 0x90 : 0x80);
            const uint8_t velocity = beat == 10 ? 100 : 0;
            const uint8_t midi[] = {
                command, uint8_t(midiNote), velocity,
                command, uint8_t(midiNote + 7), velocity,
                command, uint8_t(midiNote + 12), velocity
            };
            if (check(VirusProcessMidi(virus.get(), midi, sizeof midi), "VirusProcessMidi")) return 3;
            midiMessages += 3;
        }
        if (check(VirusProcessBlock(virus.get(), left, right, block), "VirusProcessBlock")) return 4;
        for (unsigned j = 0; j < block; ++j) {
            pcm[(size_t(i) * block + j) * 2] = left[j];
            pcm[(size_t(i) * block + j) * 2 + 1] = right[j];
        }
    }
    const double wall = std::chrono::duration<double>(Clock::now() - startWall).count();
    const double cpu = processCpuSeconds() - startCpu;
    double energy = 0;
    float peak = 0;
    for (float sample : pcm) {
        if (!std::isfinite(sample)) return check(5, "PCM finite");
        energy += double(sample) * sample;
        peak = std::fmax(peak, std::fabs(sample));
    }
    if (peak == 0) return check(5, "PCM signal");
    if (pcmPath && std::strcmp(pcmPath, "-") != 0) {
        auto *file = std::fopen(pcmPath, "wb");
        if (!file) return check(6, "PCM open");
        const auto written = std::fwrite(pcm.data(), sizeof(float), pcm.size(), file);
        if (std::fclose(file) || written != pcm.size()) return check(6, "PCM write");
    }
    std::printf("audio_s=%d wall_s=%.6f cpu_s=%.6f cpu_percent=%.3f init_s=%.6f rms=%.8f peak=%.8f\n",
                seconds, wall, cpu, 100 * cpu / seconds,
                std::chrono::duration<double>(initEnd - initStart).count(), std::sqrt(energy / pcm.size()), peak);
    std::printf("preset_loads=%u midi_messages=%u\n", presetLoads, midiMessages);
#ifdef DSP56K_RECOMP_STATS
    std::printf("aot_blocks=%zu aot_dispatches=%llu skipped_polls=%llu\n", routeBlocks(*virus),
                static_cast<unsigned long long>(routeHits(*virus)),
                static_cast<unsigned long long>(routeSkippedPolls(*virus)));
    std::printf("version_hits=%llu version_misses=%llu\n",
                static_cast<unsigned long long>(routeVersionHits(*virus)),
                static_cast<unsigned long long>(routeVersionMisses(*virus)));
    if (!routeHits(*virus)) return check(7, "AOT dispatch");
#endif
#ifdef DSP56K_RECOMP_DISCOVERY
    if (!routeWriteDiscovery(argv[4], argv[5])) return check(8, "Discovery write");
#endif
}
