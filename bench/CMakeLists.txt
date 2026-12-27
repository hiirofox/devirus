cmake_minimum_required(VERSION 3.20)
project(virus_bench LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
get_filename_component(root "${CMAKE_CURRENT_SOURCE_DIR}/.." ABSOLUTE)

# Only use the published package, even when another build is in the CMake registry.
set(devirus_DIR "${root}/engine/native/lib/cmake/devirus")
find_package(devirus CONFIG REQUIRED NO_DEFAULT_PATH PATHS "${devirus_DIR}")
set(ROUTE_MODE jit CACHE STRING "" FORCE)
add_subdirectory("${root}/sd88me_route" route EXCLUDE_FROM_ALL)

foreach(mode native asmjit)
    add_executable(bench_${mode} runner.cpp)
    target_include_directories(bench_${mode} PRIVATE "${root}/mintest")
endforeach()
target_link_libraries(bench_native PRIVATE devirus::virus_abi)
target_compile_definitions(bench_native PRIVATE BENCH_NATIVE_DIAGNOSTICS)
target_link_libraries(bench_asmjit PRIVATE virus_sd88me)
