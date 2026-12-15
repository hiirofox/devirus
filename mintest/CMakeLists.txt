cmake_minimum_required(VERSION 3.20)
project(devirus_mintest LANGUAGES C)

if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/../engine/native/lib/cmake/devirus/devirusConfig.cmake")
    find_package(devirus CONFIG REQUIRED PATHS "${CMAKE_CURRENT_SOURCE_DIR}/../engine/native" NO_DEFAULT_PATH)
else()
    add_subdirectory(../engine engine)
endif()
add_executable(test test.c)
target_compile_features(test PRIVATE c_std_11)
target_link_libraries(test PRIVATE devirus::virus_abi winmm user32 avrt)
add_custom_command(TARGET test POST_BUILD
    COMMAND "${CMAKE_COMMAND}" -E copy_if_different
        "${CMAKE_CURRENT_SOURCE_DIR}/../engine/snow_command_stream_be.bin"
        "$<TARGET_FILE_DIR:test>"
    VERBATIM
)
