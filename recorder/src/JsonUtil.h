#pragma once
// Nested JSON values from Windows.Data.Json can be plain JsonValue objects that don't expose the
// JsonObject / JsonArray interface, so a direct as<JsonObject>() throws E_NOINTERFACE.
#include <winrt/Windows.Data.Json.h>

inline winrt::Windows::Data::Json::JsonObject JsonAsObject(winrt::Windows::Data::Json::IJsonValue const& v) {
  using namespace winrt::Windows::Data::Json;
  if (auto o = v.try_as<JsonObject>()) return o;
  return JsonObject::Parse(v.Stringify());
}
inline winrt::Windows::Data::Json::JsonArray JsonAsArray(winrt::Windows::Data::Json::IJsonValue const& v) {
  using namespace winrt::Windows::Data::Json;
  if (auto a = v.try_as<JsonArray>()) return a;
  return JsonArray::Parse(v.Stringify());
}
