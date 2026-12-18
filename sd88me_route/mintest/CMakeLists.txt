cmake_minimum_required(VERSION 3.20)
project(sd88me_snow_mintest LANGUAGES C CXX)

find_package(sd88me_snow CONFIG REQUIRED PATHS "${CMAKE_CURRENT_SOURCE_DIR}/../native")
add_executable(mintest test.c)
target_compile_features(mintest PRIVATE c_std_11)
target_include_directories(mintest PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/../../mintest")
target_link_libraries(mintest PRIVATE sd88me_snow::virus_sd88me winmm user32 avrt)
