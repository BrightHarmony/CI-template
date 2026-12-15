#include <array>
#include <span>

int main() {
    const std::array values{2, 3, 5};
    const std::span<const int> view{values};
    return view.front() + view[1] == view.back() ? 0 : 1;
}
