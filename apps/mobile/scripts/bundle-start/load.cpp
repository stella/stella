// Runs each named file, bytecode or source, in one Hermes runtime set up as
// the app sets it up, and exits 1 at the first error.
#include <hermes/hermes.h>
#include <jsi/jsi.h>

#include <fstream>
#include <iostream>
#include <iterator>
#include <memory>
#include <string>

using facebook::jsi::Runtime;
using facebook::jsi::Value;

int main(int argc, char **argv) {
  auto runtime = facebook::hermes::makeHermesRuntime(
      hermes::vm::RuntimeConfig::Builder().withMicrotaskQueue(true).build());
  auto print = facebook::jsi::Function::createFromHostFunction(
      *runtime,
      facebook::jsi::PropNameID::forAscii(*runtime, "print"),
      1,
      [](Runtime &rt, const Value &, const Value *args, size_t count) {
        for (size_t i = 0; i < count; i++) {
          std::cout << args[i].toString(rt).utf8(rt) << "\n";
        }
        return Value::undefined();
      });
  runtime->global().setProperty(*runtime, "print", print);

  for (int i = 1; i < argc; i++) {
    std::ifstream file(argv[i], std::ios::binary);
    if (!file) {
      std::cerr << "cannot read " << argv[i] << std::endl;
      return 1;
    }
    std::string bytes((std::istreambuf_iterator<char>(file)), {});
    try {
      runtime->evaluateJavaScript(
          std::make_shared<facebook::jsi::StringBuffer>(std::move(bytes)),
          argv[i]);
      while (!runtime->drainMicrotasks()) {
      }
    } catch (const facebook::jsi::JSError &error) {
      std::cerr << error.getMessage() << "\n" << error.getStack() << std::endl;
      return 1;
    } catch (const std::exception &error) {
      std::cerr << error.what() << std::endl;
      return 1;
    }
  }
  return 0;
}
