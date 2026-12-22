// Generated from conformance/workerd-compat-flags.capnp (workerd 1.20261217.1) by
// `npx tsx conformance/workerd-matrix.ts`: do not edit. test/workerd-matrix.test.ts checks it.

/**
 * workerd's compatibility flags, one a line in workerd's code order: the enable name, the
 * disable name (`-`: none), the enable date (`*`: every date; `-`: none), then each
 * `$impliedByAfterDate` as `<enable name>[,<enable name>]@<date>`.
 */
export const COMPATIBILITY_FLAG_TABLE = `
formdata_parser_supports_files formdata_parser_converts_files_to_strings 2021-11-03
fetch_refuses_unknown_protocols fetch_treats_unknown_protocols_as_http 2021-11-10
html_rewriter_treats_esi_include_as_void_tag - -
durable_object_fetch_requires_full_url durable_object_fetch_allows_relative_url 2021-11-10
streams_byob_reader_detaches_buffer streams_byob_reader_does_not_detach_buffer 2021-11-10
streams_enable_constructors streams_disable_constructors 2022-11-30
workers_api_getters_setters_on_prototype workers_api_getters_setters_on_instance 2022-01-31
minimal_subrequests no_minimal_subrequests 2022-04-05
no_cots_on_external_fetch cots_on_external_fetch 2022-03-08
url_standard url_original 2022-10-31
global_navigator no_global_navigator 2022-03-21
capture_async_api_throws do_not_capture_async_api_throws 2022-10-31
r2_public_beta_bindings r2_internal_beta_bindings *
durable_object_alarms - -
dont_substitute_null_on_type_error substitute_null_on_type_error 2022-06-01
transformstream_enable_standard_constructor transformstream_disable_standard_constructor 2022-11-30
r2_list_honor_include - 2022-08-04
export_commonjs_default export_commonjs_namespace 2022-10-31
durable_object_rename - -
web_socket_compression no_web_socket_compression 2023-08-15
nodejs_compat no_nodejs_compat 2026-08-04
tcp_sockets_support - -
response_redirect_url_standard response_redirect_url_original 2023-03-14
experimental - -
durable_object_get_existing - -
http_headers_getsetcookie no_http_headers_getsetcookie 2023-03-01
dynamic_dispatch_tunnel_exceptions dynamic_dispatch_treat_exceptions_as_500 2023-03-01
service_binding_extra_handlers - -
no_cf_botmanagement_default cf_botmanagement_default 2023-08-01
urlsearchparams_delete_has_value_arg no_urlsearchparams_delete_has_value_arg 2023-07-01
strict_compression_checks no_strict_compression_checks 2023-08-01
brotli_content_encoding no_brotli_content_encoding 2024-04-29
strict_crypto_checks no_strict_crypto_checks 2023-08-01
rtti_api - -
webgpu - -
crypto_preserve_public_exponent no_crypto_preserve_public_exponent 2023-12-01
vectorize_query_metadata_optional vectorize_query_original 2023-11-08
unsafe_module - -
js_rpc - -
no_global_importscripts global_importscripts 2024-03-04
nodejs_als no_nodejs_als -
queues_json_messages no_queues_json_messages 2024-03-18
python_workers - - python_workers_development@2000-01-01
fetcher_no_get_put_delete fetcher_has_get_put_delete 2024-03-26
unwrap_custom_thenables no_unwrap_custom_thenables 2024-04-01
rpc no_rpc 2024-04-03
internal_stream_byob_return_view internal_stream_byob_return_undefined 2024-05-13
blob_standard_mime_type blob_legacy_mime_type 2024-06-03
fetch_standard_url fetch_legacy_url 2024-06-03
nodejs_compat_v2 no_nodejs_compat_v2 2026-08-04 nodejs_compat@2024-09-23
global_fetch_strictly_public global_fetch_private_origin -
new_module_registry legacy_module_registry 2026-11-17
cache_option_enabled cache_option_disabled 2024-11-11
kv_direct_binding - -
allow_custom_ports ignore_custom_ports 2024-09-02
increase_websocket_message_size - -
internal_writable_stream_abort_clears_queue internal_writable_stream_abort_does_not_clear_queue 2024-09-02
python_workers_development - -
nodejs_zlib no_nodejs_zlib - nodejs_compat,nodejs_compat_v2@2024-09-23
replica_routing - -
enable_d1_with_sessions_api - -
handle_cross_request_promise_resolution no_handle_cross_request_promise_resolution 2024-10-14
set_tostring_tag do_not_set_tostring_tag 2024-09-26
upper_case_all_http_methods no_upper_case_all_http_methods 2024-10-14
python_external_packages - -
disable_top_level_await_in_require enable_top_level_await_in_require 2024-12-02
fixup-transform-stream-backpressure original-transform-stream-backpressure 2024-12-16
tail_worker_user_spans - -
cache_no_cache_enabled cache_no_cache_disabled - cache_option_enabled@2025-08-07
python_workers_20250116 no_python_workers_20250116 - python_workers@2025-09-29
request_cf_overrides_cache_rules no_request_cf_overrides_cache_rules 2025-04-02
memory_cache_delete - -
unique_ctx_per_invocation - 2025-03-10
nonclass_entrypoint_reuses_ctx_across_invocations - -
queue_consumer_no_wait_for_wait_until queue_consumer_wait_for_wait_until -
nodejs_compat_populate_process_env nodejs_compat_do_not_populate_process_env - nodejs_compat@2025-04-01
cache_api_request_cf_overrides_cache_rules no_cache_api_request_cf_overrides_cache_rules 2025-05-19
disallow_importable_env allow_importable_env -
assets_navigation_prefers_asset_serving assets_navigation_has_no_effect 2025-04-01
cache_api_compat_flags no_cache_api_compat_flags 2025-04-19
python_workers_durable_objects - -
streaming_tail_worker - -
urlpattern_standard urlpattern_original 2025-05-01
enable_weak_ref disable_weak_ref 2025-05-05
request_signal_passthrough no_request_signal_passthrough -
enable_navigator_language disable_navigator_language 2025-05-19
enable_web_file_system - -
enable_abortsignal_rpc disable_abortsignal_rpc 2027-01-12
allow_eval_during_startup disallow_eval_during_startup 2025-06-01
enable_request_signal disable_request_signal 2026-11-17
connect_pass_through - -
bind_asynclocalstorage_snapshot_to_request do_not_bind_asynclocalstorage_snapshot_to-request 2025-06-16
throw_on_unrecognized_import_assertion ignore_unrecognized_import_assertion 2025-06-16
python_workflows disable_python_workflows - python_workers@2025-09-20
unsupported_process_actual_platform - -
enable_nodejs_process_v2 disable_nodejs_process_v2 - nodejs_compat@2025-09-15
set_event_target_this no_set_event_target_this 2025-08-01
set_forwardable_email_full_headers set_forwardable_email_single_headers 2025-08-01
enable_nodejs_http_modules disable_nodejs_http_modules - nodejs_compat@2025-08-15
pedantic_wpt non_pedantic_wpt -
expose_global_message_channel no_expose_global_message_channel 2025-08-15
enable_nodejs_http_server_modules disable_nodejs_http_server_modules - enable_nodejs_http_modules@2025-09-01
python_no_global_handlers disable_python_no_global_handlers 2025-08-14
enable_nodejs_fs_module disable_nodejs_fs_module - nodejs_compat@2025-09-15
enable_nodejs_os_module disable_nodejs_os_module - nodejs_compat@2025-09-15
python_workers_force_new_vendor_path - 2025-08-11
remove_nodejs_compat_eol add_nodejs_compat_eol - nodejs_compat@2025-09-01
enable_validate_workflow_entrypoint disable_validate_workflow_entrypoint 2025-09-20
python_dedicated_snapshot disable_python_dedicated_snapshot - python_workers_20250116@2025-10-16
typescript_strip_types - -
enable_nodejs_http2_module disable_nodejs_http2_module - nodejs_compat@2025-09-01
allow_insecure_inefficient_logged_eval - -
strip_authorization_on_cross_origin_redirect retain_authorization_on_cross_origin_redirect 2025-09-01
enhanced_error_serialization legacy_error_serialization 2026-04-21
enable_email_sending_queuing disable_email_sending_queuing -
remove_nodejs_compat_eol_v22 add_nodejs_compat_eol_v22 - remove_nodejs_compat_eol@2027-04-30
remove_nodejs_compat_eol_v23 add_nodejs_compat_eol_v23 - remove_nodejs_compat_eol_v24@2025-09-01
remove_nodejs_compat_eol_v24 add_nodejs_compat_eol_v24 - remove_nodejs_compat_eol@2028-04-30
enable_nodejs_console_module disable_nodejs_console_module - nodejs_compat@2025-09-21
enable_nodejs_vm_module disable_nodejs_vm_module - nodejs_compat@2025-10-01
enable_nodejs_perf_hooks_module disable_nodejs_perf_hooks_module - nodejs_compat@2026-03-17
enable_global_performance_classes disable_global_performance_classes - nodejs_compat@2026-03-17
enable_nodejs_domain_module disable_nodejs_domain_module - nodejs_compat@2025-12-04
enable_nodejs_v8_module disable_nodejs_v8_module - nodejs_compat@2026-03-17
enable_nodejs_tty_module disable_nodejs_tty_module - nodejs_compat@2026-03-17
enable_nodejs_punycode_module disable_nodejs_punycode_module - nodejs_compat@2025-12-04
enable_nodejs_cluster_module disable_nodejs_cluster_module - nodejs_compat@2025-12-04
enable_nodejs_child_process_module disable_nodejs_child_process_module - nodejs_compat@2026-03-17
enable_nodejs_worker_threads_module disable_nodejs_worker_threads_module - nodejs_compat@2026-03-17
enable_nodejs_stream_wrap_module disable_nodejs_stream_wrap_module - nodejs_compat@2026-01-29
enable_nodejs_wasi_module disable_nodejs_wasi_module - nodejs_compat@2025-12-04
enable_nodejs_dgram_module disable_nodejs_dgram_module - nodejs_compat@2026-01-29
enable_nodejs_inspector_module disable_nodejs_inspector_module - nodejs_compat@2026-01-29
enable_nodejs_trace_events_module disable_nodejs_trace_events_module - nodejs_compat@2025-12-04
enable_nodejs_readline_module disable_nodejs_readline_module - nodejs_compat@2026-03-17
enable_nodejs_repl_module disable_nodejs_repl_module - nodejs_compat@2026-03-17
enable_nodejs_sqlite_module disable_nodejs_sqlite_module - nodejs_compat@2026-01-29
enable_ctx_exports disable_ctx_exports 2025-11-17
enable_python_external_sdk disable_python_external_sdk 2026-04-21
enable_fast_jsg_struct disable_fast_jsg_struct 2025-12-03
cache_reload_enabled cache_reload_disabled -
enable_streams_nodejs_v24_compat disable_streams_nodejs_v24_compat -
python_check_rng_state disable_python_check_rng_state - python_workers@2025-12-16
immutable_api_prototypes mutable_api_prototypes -
fetch_iterable_type_support no_fetch_iterable_type_support 2026-02-19
env_module_nullable_support no_env_module_nullable_support -
precise_timers no_precise_timers -
fetch_iterable_type_support_override_adjustment no_fetch_iterable_type_support_override_adjustment - fetch_iterable_type_support@2026-01-15
strip_bom_in_read_all_text do_not_strip_bom_in_read_all_text 2026-01-13 pedantic_wpt@2026-01-13
allow_irrevocable_stub_storage - -
rpc_params_dup_stubs rpc_params_transfer_stubs 2026-01-20
enable_nodejs_global_timers no_nodejs_global_timers - nodejs_compat@2026-02-10
streams_no_default_auto_allocate_chunk_size streams_auto_allocate_chunk_size_default -
python_workflows_implicit_dependencies no_python_workflows_implicit_dependencies - python_workers@2026-02-25
require_returns_default_export require_returns_namespace 2026-01-22
python_request_headers_preserve_commas disable_python_request_headers_preserve_commas 2026-02-17
queue_expose_error_codes no_queue_expose_error_codes 2026-03-12
text_decoder_replace_surrogates disable_text_decoder_replace_surrogates 2026-02-24 pedantic_wpt@2026-02-24
containers_pid_namespace no_containers_pid_namespace 2026-04-01
delete_all_deletes_alarm delete_all_preserves_alarm 2026-02-24
unhandled_rejection_after_microtask_checkpoint no_unhandled_rejection_after_microtask_checkpoint 2026-03-03
text_decoder_cjk_decoder disable_text_decoder_cjk_decoder 2026-03-03
websocket_close_reason_byte_limit no_websocket_close_reason_byte_limit 2026-03-03
enable_version_api - -
websocket_standard_binary_type no_websocket_standard_binary_type 2026-03-17
writable_stream_spec_compliant_writer no_writable_stream_spec_compliant_writer 2026-03-24
encoder_stream_spec_compliant_backpressure no_encoder_stream_spec_compliant_backpressure 2026-03-24
spec_compliant_property_attributes no_spec_compliant_property_attributes -
workflows_preserve_non_retryable_error_message workflows_replace_non_retryable_error_message 2026-05-14
web_socket_auto_reply_to_close web_socket_manual_reply_to_close 2026-04-07
enable_ctx_version_metadata - -
no_resizable_array_buffer_in_blob resizable_array_buffer_in_blob -
diagnostics_channel_has_subscribers_getter no_diagnostics_channel_has_subscribers_getter 2026-05-19
workflows_step_rollback - -
python_process_pth_files disable_python_process_pth_files 2026-05-26
throw_on_not_implemented_tls_options no_throw_on_not_implemented_tls_options 2026-06-16
auto_grpc_convert - -
python_workers_20260610 no_python_workers_20260610 -
enable_nodejs_inspector_local_dev - -
d1_binding_jsrpc - -
workflows_bindings_rpc - -
typescript_implemented_streams - -
expose_draining_reader - -
workflows_enable_fast_engine_creation workflows_disable_fast_engine_creation 2026-08-11
wasm_memory_discard - -
python_workers_314 no_python_workers_314 - python_workers@2026-09-08
spec_compliant_dispatch_exceptions no_spec_compliant_dispatch_exceptions 2026-09-15
auto_inject_python_workers no_auto_inject_python_workers -
durable_object_io_tasks_prevent_eviction durable_object_io_tasks_do_not_prevent_eviction 2026-10-01
webcrypto_modern_algorithms - -
wasm_esm_integration_builtins - -
pipe_to_backward_propagation no_pipe_to_backward_propagation 2026-11-17
cache_option_preserves_cache_control cache_option_overrides_cache_control 2026-11-17
durable_object_snapshots - -
connect_handler_starttls - -
offpeak_location_hint - -
python_shared_standard_library - - python_workers@2026-11-19
wasm_source_url_support no_wasm_source_url_support 2026-12-01
temporal no_temporal 2026-12-01
python_zstd_snapshot - -
nodejs_process_version_24 no_nodejs_process_version_24 2026-11-24
r2_binding_jsrpc - -
rpc_dispose_cancels_call no_rpc_dispose_cancels_call 2027-01-12
expose_serialization_test_class - -
python_dedicated_snapshot_keep_import_caches no_python_dedicated_snapshot_keep_import_caches - python_workers@2026-12-10
websocket_standard_url_and_extensions websocket_legacy_url_and_extensions -
fetch_invalid_response_type_error fetch_invalid_response_legacy_error -
connect_handler_immediate_tls - -
udp_ingress no_udp_ingress 2026-12-16
fetch_redirect_error no_fetch_redirect_error 2026-12-22
webcrypto_ed25519_spec_verify no_webcrypto_ed25519_spec_verify 2027-01-12
internal_new_http_client - -
import_defer - -
blob_string_parts_usvstring blob_string_parts_wtf8 2027-01-26
node_events_args_standard node_events_args_legacy 2027-01-12
node_assert_loose_equality no_node_assert_loose_equality 2027-01-26
zlib_string_utf8_standard zlib_string_utf8_legacy 2027-01-19
udp_egress - -
`;

/**
 * The schema field number (`@<n>`) of each line of the table, in the table's order: workerd's
 * `Cloudflare.compatibilityFlags` lists the flags by it, which is not quite the code order.
 */
export const COMPATIBILITY_FLAG_ORDINALS =
  "0 1 2 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 49 50 51 52 53 54 55 56 57 58 59 60 61 62 64 65 66 67 68 69 70 71 72 73 74 92 75 76 77 78 79 80 81 82 83 84 85 86 87 88 89 90 91 93 94 95 96 97 98 99 100 101 102 103 104 105 106 107 108 109 110 111 112 113 114 115 116 117 118 119 120 121 122 123 124 125 126 127 128 129 130 131 132 133 134 135 136 137 138 139 140 141 142 143 144 145 146 147 148 149 150 151 152 153 154 155 156 157 158 159 160 161 162 163 164 165 166 167 168 169 170 171 172 173 174 175 176 177 178 179 180 181 182 183 184 185 186 187 188 189 190 191 192 193 194 195 196 197 198 199 200 201 202 203 204 205 206 207 208 209 210 211 212 213 214 215 216 217 218 219";

/**
 * The flags CellB behaves as with on, observably, whatever a project's date and flags (the
 * `differs` entries `as: "enabled"` of conformance/compat-flags.ts): `createProjectRuntime`
 * reports each one a project's date leaves off.
 */
export const ALWAYS_ON_FLAGS =
  "formdata_parser_supports_files fetch_refuses_unknown_protocols durable_object_fetch_requires_full_url streams_byob_reader_detaches_buffer streams_enable_constructors workers_api_getters_setters_on_prototype url_standard capture_async_api_throws dont_substitute_null_on_type_error transformstream_enable_standard_constructor r2_list_honor_include export_commonjs_default response_redirect_url_standard http_headers_getsetcookie no_cf_botmanagement_default urlsearchparams_delete_has_value_arg strict_compression_checks brotli_content_encoding strict_crypto_checks crypto_preserve_public_exponent fetcher_no_get_put_delete unwrap_custom_thenables rpc internal_stream_byob_return_view fetch_standard_url increase_websocket_message_size internal_writable_stream_abort_clears_queue nodejs_zlib set_tostring_tag disable_top_level_await_in_require fixup-transform-stream-backpressure enable_weak_ref allow_eval_during_startup throw_on_unrecognized_import_assertion set_event_target_this enable_nodejs_http_modules expose_global_message_channel enable_nodejs_http_server_modules enable_nodejs_fs_module enable_nodejs_os_module enable_nodejs_http2_module allow_insecure_inefficient_logged_eval strip_authorization_on_cross_origin_redirect enable_nodejs_console_module enable_nodejs_vm_module enable_nodejs_perf_hooks_module enable_global_performance_classes enable_nodejs_domain_module enable_nodejs_v8_module enable_nodejs_tty_module enable_nodejs_punycode_module enable_nodejs_cluster_module enable_nodejs_child_process_module enable_nodejs_worker_threads_module enable_nodejs_stream_wrap_module enable_nodejs_wasi_module enable_nodejs_dgram_module enable_nodejs_inspector_module enable_nodejs_trace_events_module enable_nodejs_readline_module enable_nodejs_repl_module enable_nodejs_sqlite_module enable_ctx_exports precise_timers strip_bom_in_read_all_text allow_irrevocable_stub_storage streams_no_default_auto_allocate_chunk_size text_decoder_replace_surrogates unhandled_rejection_after_microtask_checkpoint writable_stream_spec_compliant_writer encoder_stream_spec_compliant_backpressure spec_compliant_property_attributes web_socket_auto_reply_to_close diagnostics_channel_has_subscribers_getter pipe_to_backward_propagation cache_option_preserves_cache_control offpeak_location_hint fetch_invalid_response_type_error webcrypto_ed25519_spec_verify blob_string_parts_usvstring node_assert_loose_equality";

/** Those of them that are Node.js modules: CellB gives them under nodejs_compat only. */
export const NODE_MODULE_FLAGS =
  "nodejs_zlib enable_nodejs_http_modules enable_nodejs_http_server_modules enable_nodejs_fs_module enable_nodejs_os_module enable_nodejs_http2_module enable_nodejs_console_module enable_nodejs_vm_module enable_nodejs_perf_hooks_module enable_nodejs_domain_module enable_nodejs_v8_module enable_nodejs_tty_module enable_nodejs_punycode_module enable_nodejs_cluster_module enable_nodejs_child_process_module enable_nodejs_worker_threads_module enable_nodejs_stream_wrap_module enable_nodejs_wasi_module enable_nodejs_dgram_module enable_nodejs_inspector_module enable_nodejs_trace_events_module enable_nodejs_readline_module enable_nodejs_repl_module enable_nodejs_sqlite_module";
