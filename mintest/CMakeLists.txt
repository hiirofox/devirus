cmake_minimum_required(VERSION 3.20)

if(CMAKE_GENERATOR MATCHES "Ninja")
    find_program(vswhere vswhere.exe HINTS "$ENV{ProgramFiles\(x86\)}/Microsoft Visual Studio/Installer" REQUIRED)
    execute_process(COMMAND "${vswhere}" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        OUTPUT_VARIABLE vs OUTPUT_STRIP_TRAILING_WHITESPACE COMMAND_ERROR_IS_FATAL ANY)
    file(WRITE "${CMAKE_BINARY_DIR}/sdk.cmd" "@echo off\ncall \"${vs}/VC/Auxiliary/Build/vcvars64.bat\" >nul || exit /b 1\nset INCLUDE\nset LIB\necho SDKPATH=%PATH%\n")
    execute_process(COMMAND cmd /d /c sdk.cmd WORKING_DIRECTORY "${CMAKE_BINARY_DIR}"
        OUTPUT_VARIABLE sdk COMMAND_ERROR_IS_FATAL ANY)
    foreach(var INCLUDE LIB SDKPATH)
        string(REGEX MATCH "(^|\n)${var}=([^\r\n]+)" match "${sdk}")
        if(NOT match)
            message(FATAL_ERROR "Missing ${var} from vcvars64.bat")
        endif()
        file(TO_CMAKE_PATH "${CMAKE_MATCH_2}" sdk_${var})
        set(ENV{${var}} "${CMAKE_MATCH_2}")
    endforeach()
    set(ENV{PATH} "$ENV{SDKPATH}")
    find_program(clang_path clang HINTS "D:/Program Files/LLVM/bin" "C:/Program Files/LLVM/bin" REQUIRED)
    set(CMAKE_C_COMPILER "${clang_path}" CACHE FILEPATH "Clang compiler")
endif()
if(CMAKE_GENERATOR STREQUAL "Ninja" AND NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release CACHE STRING "Build type" FORCE)
endif()
project(devirus_mintest LANGUAGES C)

if(NOT WIN32 OR NOT CMAKE_C_COMPILER_ID STREQUAL "Clang")
    message(FATAL_ERROR "Use Clang on Windows with Ninja or Visual Studio -T ClangCL")
endif()
if(NOT CMAKE_CONFIGURATION_TYPES AND NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release CACHE STRING "Build type" FORCE)
endif()

find_program(node node.exe REQUIRED)
set(engine "${CMAKE_CURRENT_SOURCE_DIR}/../engine")
set(firmware "${CMAKE_CURRENT_SOURCE_DIR}/../firmware/snow_command_stream_be.bin")
set(split "${CMAKE_CURRENT_BINARY_DIR}/split")
set(units 16)
set(hot_pages 2 5 4 1 8 681 6 690 0 635 7 10 3 689)
math(EXPR last "${units} - 1")
set(parts "${split}/dispatch.c")
foreach(page IN LISTS hot_pages)
    list(APPEND parts "${split}/hot_${page}.c")
endforeach()
foreach(i RANGE 0 ${last})
    list(APPEND parts "${split}/part_${i}.c")
endforeach()
add_custom_command(OUTPUT ${parts}
    COMMAND "${node}" "${CMAKE_CURRENT_SOURCE_DIR}/split.mjs" "${engine}/snow.c" "${split}" ${units} ${hot_pages}
    DEPENDS "${engine}/snow.c" "${engine}/dsp_runtime.c" "${CMAKE_CURRENT_SOURCE_DIR}/split.mjs"
    VERBATIM
)
add_executable(test test.c ${parts}
    "${engine}/boot.c"
    "${engine}/dsp_runtime.c"
    "${engine}/esai.c"
    "${engine}/params.c"
    "${engine}/virus_abi.c"
)
target_compile_features(test PRIVATE c_std_11)
target_include_directories(test PRIVATE "${engine}")
target_link_libraries(test PRIVATE winmm user32 avrt)
option(SNOW_TRAIN "Build the offline profile trainer" OFF)
set(SNOW_PROFILE "" CACHE FILEPATH "LLVM profile for ThinLTO")
if(SNOW_TRAIN)
    execute_process(COMMAND "${CMAKE_C_COMPILER}" -print-resource-dir OUTPUT_VARIABLE resource OUTPUT_STRIP_TRAILING_WHITESPACE COMMAND_ERROR_IS_FATAL ANY)
    target_compile_definitions(test PRIVATE SNOW_TRAIN)
    target_compile_options(test PRIVATE -fprofile-generate)
    target_link_libraries(test PRIVATE "${resource}/lib/windows/clang_rt.profile-x86_64.lib")
    target_link_options(test PRIVATE -Xlinker /include:__llvm_profile_runtime)
elseif(SNOW_PROFILE)
    target_compile_options(test PRIVATE -flto=thin "-fprofile-use=${SNOW_PROFILE}")
    target_link_options(test PRIVATE -flto=thin)
    set_property(SOURCE ${parts} test.c "${engine}/boot.c" "${engine}/dsp_runtime.c" "${engine}/esai.c" "${engine}/params.c" "${engine}/virus_abi.c" APPEND PROPERTY OBJECT_DEPENDS "${SNOW_PROFILE}")
endif()
if(CMAKE_C_COMPILER_FRONTEND_VARIANT STREQUAL "MSVC")
    target_compile_options(test PRIVATE "$<$<CONFIG:Release>:/clang:-O3;/clang:-ffast-math>")
else()
    target_compile_options(test PRIVATE "$<$<CONFIG:Release>:-O3;-ffast-math>")
    set_source_files_properties(test.c PROPERTIES COMPILE_OPTIONS "-fno-fast-math")
endif()
foreach(dir IN LISTS sdk_INCLUDE)
    if(IS_DIRECTORY "${dir}")
        target_include_directories(test SYSTEM PRIVATE "${dir}")
    endif()
endforeach()
target_link_directories(test PRIVATE ${sdk_LIB})
set_property(TARGET test APPEND PROPERTY LINK_DEPENDS "${firmware}")
add_custom_command(TARGET test POST_BUILD
    COMMAND "${CMAKE_COMMAND}" -E copy_if_different "${firmware}" "$<TARGET_FILE_DIR:test>"
    VERBATIM
)

