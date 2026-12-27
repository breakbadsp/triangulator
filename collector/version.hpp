#pragma once

#include <string_view>

namespace triangulator::collector
{

// The git version of this build, such as v0.3.1-53-g2815d56f, or "unknown".
// It has its own object file, so a new commit does not recompile main.cpp.
[[nodiscard]] std::string_view BuildVersion() noexcept;

}  // namespace triangulator::collector
