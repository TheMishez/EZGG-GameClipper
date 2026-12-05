cmake_minimum_required(VERSION 3.24)
project(ezgg_recorder LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

if(NOT MSVC)
  message(FATAL_ERROR "EZGG recorder must be built with MSVC (Visual Studio 2022+) on Windows.")
endif()

add_executable(ezgg-recorder WIN32
  src/main.cpp
  src/Log.cpp
  src/Settings.cpp
  src/ReplayBuffer.cpp
  src/VideoCapture.cpp
  src/VideoEncoder.cpp
  src/AudioTrack.cpp
  src/ClipWriter.cpp
  src/PipeServer.cpp
  src/Cs2Gsi.cpp
  src/GameDetect.cpp
  src/Extras.cpp
  src/Exporter.cpp
  src/Tray.cpp
  src/Sounds.cpp
  src/Match.cpp
  src/Inputs.cpp
  src/Webcam.cpp
  src/Streamer.cpp
  src/TwitchVod.cpp
  res/recorder.rc
)

target_compile_definitions(ezgg-recorder PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(ezgg-recorder PRIVATE /W3 /EHsc /permissive- /utf-8 /MP)
# Release: optimize for speed, link-time codegen
target_compile_options(ezgg-recorder PRIVATE $<$<CONFIG:Release>:/O2 /GL>)
target_link_options(ezgg-recorder PRIVATE $<$<CONFIG:Release>:/LTCG /OPT:REF /OPT:ICF>)

target_link_libraries(ezgg-recorder PRIVATE
  d3d11 dxgi d3dcompiler mmdevapi
  mfplat mfuuid mfreadwrite mf wmcodecdspuuid
  ole32 oleaut32 propsys shell32 user32 gdi32 winmm windowscodecs dbghelp ws2_32 psapi winhttp
  windowsapp
)

option(EZGG_BUILD_TESTS "Build recorder regression tests" OFF)
if(EZGG_BUILD_TESTS)
  enable_testing()
  add_executable(webcam-h264-test ../tools/webcam-h264.test.cpp)
  target_include_directories(webcam-h264-test PRIVATE src)
  add_test(NAME webcam-h264-header COMMAND webcam-h264-test)
  add_executable(studio-timing-test ../tools/studio-timing.test.cpp)
  target_include_directories(studio-timing-test PRIVATE src)
  add_test(NAME studio-timing COMMAND studio-timing-test)
  add_executable(deadlock-hud-test ../tools/deadlock-hud.test.cpp)
  target_include_directories(deadlock-hud-test PRIVATE src)
  add_test(NAME deadlock-hud COMMAND deadlock-hud-test)
  add_executable(replay-disk-test ../tools/replay-disk.test.cpp src/ReplayBuffer.cpp)
  target_include_directories(replay-disk-test PRIVATE src)
  target_compile_definitions(replay-disk-test PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
  add_test(NAME replay-disk-writer COMMAND replay-disk-test)
endif()
