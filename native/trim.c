// trim() returns freed memory from inside glibc's heap; glibc on its own only releases the top of the heap.
#include <node_api.h>
#include <stddef.h>

// Weak, so the addon still loads (with available=false) where malloc_trim doesn't exist.
extern int malloc_trim(size_t) __attribute__((weak));

static napi_value Trim(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value out;
  napi_get_boolean(env, malloc_trim ? malloc_trim(0) == 1 : 0, &out);
  return out;
}

static napi_value Init(napi_env env, napi_value exports) {
  napi_value fn, available;
  napi_create_function(env, "trim", NAPI_AUTO_LENGTH, Trim, NULL, &fn);
  napi_set_named_property(env, exports, "trim", fn);
  napi_get_boolean(env, malloc_trim != NULL, &available);
  napi_set_named_property(env, exports, "available", available);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)
