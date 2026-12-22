cmake_minimum_required(VERSION 3.20)
project(auto_verify LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
get_filename_component(ROOT "${CMAKE_CURRENT_SOURCE_DIR}/.." ABSOLUTE)
set(SNOW_ENGINE "" CACHE PATH "Optional native package and matching generated C sources")
if(NOT SNOW_ENGINE)
    set(SNOW_ENGINE "${CMAKE_CURRENT_BINARY_DIR}/gen")
    set(generator "${ROOT}/EngineGenerator")
    find_program(NODE node REQUIRED)
    file(GLOB inputs CONFIGURE_DEPENDS "${generator}/*.mjs" "${generator}/runtime/*"
        "${generator}/cmake/*" "${generator}/split/*.mjs"
        "${ROOT}/firmware/*.bin" "${ROOT}/firmware/*.json" "${ROOT}/firmware/*.csv")
    set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS ${inputs})
    execute_process(COMMAND "${NODE}" "${generator}/generate.mjs" release "${SNOW_ENGINE}"
        WORKING_DIRECTORY "${ROOT}" COMMAND_ERROR_IS_FATAL ANY)
    execute_process(COMMAND "${NODE}" "${generator}/split/split.mjs" "${SNOW_ENGINE}/snow.c"
        "${SNOW_ENGINE}" 16 2 640 11 12 637 5 8 641 645 646 9 648 6 1 --blocks
        WORKING_DIRECTORY "${ROOT}" COMMAND_ERROR_IS_FATAL ANY)
endif()
set(ROUTE "${ROOT}/sd88me_route")
set(DSP "${ROUTE}/.upstream/source/dsp56kEmu")
if(NOT EXISTS "${ROUTE}/.upstream/sources.cmake" OR NOT EXISTS "${ROUTE}/dsp56300/source/asmjit/CMakeLists.txt")
    message(FATAL_ERROR "Prepare sd88me_route first (see auto_verify/README.md)")
endif()
if(EXISTS "${SNOW_ENGINE}/native/lib/cmake/devirus/devirusConfig.cmake")
    set(devirus_DIR "${SNOW_ENGINE}/native/lib/cmake/devirus")
    find_package(devirus CONFIG REQUIRED PATHS "${SNOW_ENGINE}/native" NO_DEFAULT_PATH)
else()
    add_subdirectory("${SNOW_ENGINE}" native)
endif()

set(ASMJIT_STATIC ON CACHE BOOL "" FORCE)
add_subdirectory("${ROUTE}/dsp56300/source/asmjit" asmjit EXCLUDE_FROM_ALL)
include("${ROUTE}/.upstream/sources.cmake")

# The upstream scheduler only accepts its built-in port classes. Our two
# ports are clocked by SnowBootRun, so don't tick a second peripheral model.
function(adapt_source name old new)
    set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${DSP}/${name}.cpp")
    file(READ "${DSP}/${name}.cpp" src)
    string(FIND "${src}" "${old}" pos)
    if(pos EQUAL -1)
        message(FATAL_ERROR "Unsupported DSP56300 revision: ${name}.cpp")
    endif()
    string(REPLACE "${old}" "${new}" src "${src}")
    file(CONFIGURE OUTPUT "${CMAKE_CURRENT_BINARY_DIR}/bus_${name}.cpp" CONTENT "${src}" @ONLY)
endfunction()
adapt_source(dsp [=[assert(false && "Peripherals configuration is not supported");]=]
    [=[if (_pX->getType() == PeripheralType::PeripheralsNop && _pY->getType() == PeripheralType::PeripheralsNop) return dspExecNop;]=])
# Release builds otherwise log unsupported opcodes and continue silently.
adapt_source(jitops [=[fprintf(stderr, "*** JIT errNotImplemented: opcode=$%06X\n", op);]=]
    [=[extern void reportUnsupported(TWord); reportUnsupported(op);]=])
list(REMOVE_ITEM route_dsp_sources "${DSP}/dsp.cpp")
list(REMOVE_ITEM route_jit_sources "${DSP}/jitops.cpp")
add_library(dsp563_asmjit_pcm_ref STATIC ref.cpp bus.c
    "${CMAKE_CURRENT_BINARY_DIR}/bus_dsp.cpp" "${CMAKE_CURRENT_BINARY_DIR}/bus_jitops.cpp"
    ${route_base_sources} ${route_dsp_sources} ${route_jit_sources})
target_compile_definitions(dsp563_asmjit_pcm_ref PRIVATE DSP56300_DEBUGGER=0 ROUTE_JIT)
target_include_directories(dsp563_asmjit_pcm_ref PRIVATE "${SNOW_ENGINE}" "${ROUTE}/.upstream/source" "${DSP}")
target_link_libraries(dsp563_asmjit_pcm_ref PRIVATE asmjit::asmjit devirus::virus_abi winmm)
if(CMAKE_CXX_COMPILER_ID STREQUAL "Clang" AND MSVC)
    target_compile_options(dsp563_asmjit_pcm_ref PRIVATE $<$<COMPILE_LANGUAGE:CXX>:/clang:-fconstexpr-steps=10000000>)
endif()
add_executable(auto_verify main.cpp)
target_include_directories(auto_verify PRIVATE "${ROOT}/mintest" "${SNOW_ENGINE}")
target_link_libraries(auto_verify PRIVATE dsp563_asmjit_pcm_ref devirus::virus_abi)
include(CTest)
if(BUILD_TESTING)
    add_executable(pcm_test pcm_test.cpp)
    add_dependencies(auto_verify pcm_test)
    add_test(NAME alignment COMMAND pcm_test)
    add_test(NAME pcm_check COMMAND auto_verify --check 0 17 223 6123 5998 21 63 441 5599 158 2825 9)
    set_tests_properties(pcm_check PROPERTIES FAIL_REGULAR_EXPRESSION "audible_passes=0")
    foreach(preset 5545 832 2634 5872 continuous)
        add_test(NAME replay_${preset} COMMAND auto_verify --replay "${CMAKE_CURRENT_SOURCE_DIR}/${preset}.events.txt")
    endforeach()
endif()

