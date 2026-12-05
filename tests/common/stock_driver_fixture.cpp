// An actual loadable library for the installer's PE/ELF layout checks.
#ifdef _WIN32
#define STOCK_EXPORT __declspec(dllexport)
#else
#define STOCK_EXPORT __attribute__((visibility("default")))
#endif
extern "C" STOCK_EXPORT void* HmdDriverFactory(const char*, int*) { return nullptr; }
