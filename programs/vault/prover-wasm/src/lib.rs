//! `vault-prover` as WebAssembly: the same operations ([`vault_prover::handle`])
//! with the circuit artifacts handed over by JavaScript instead of read from a
//! directory. It imports nothing but the clock and the random source.

use std::{cell::RefCell, collections::HashMap, sync::Arc};

use vault_prover::{handle, CircuitFiles, Host};
use wasm_bindgen::prelude::*;

thread_local! {
    static CIRCUITS: RefCell<HashMap<String, Arc<CircuitFiles>>> = RefCell::new(HashMap::new());
}

struct Page;

impl Host for Page {
    fn circuit(&self, name: &str) -> anyhow::Result<Arc<CircuitFiles>> {
        CIRCUITS
            .with(|circuits| circuits.borrow().get(name).cloned())
            .ok_or_else(|| anyhow::anyhow!("circuit {name} is not loaded"))
    }

    fn now_ms(&self) -> f64 {
        js_sys::Date::now()
    }
}

/// Hands over one circuit's `circuit.xbc`, `pk.bin` and `vk.bin`.
#[wasm_bindgen(js_name = loadCircuit)]
pub fn load_circuit(name: String, xbc: Vec<u8>, pk: Vec<u8>, vk: Vec<u8>) {
    CIRCUITS.with(|circuits| circuits.borrow_mut().insert(name, Arc::new(CircuitFiles { xbc, pk, vk })));
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console, js_name = error)]
    fn console_error(message: &str);
}

/// One CBOR request to one CBOR response, as the native binary's stdin and stdout.
/// A panic aborts the module (wasm32 does not unwind); its message goes to the console first.
#[wasm_bindgen]
pub fn call(request: &[u8]) -> Vec<u8> {
    static HOOK: std::sync::Once = std::sync::Once::new();
    HOOK.call_once(|| std::panic::set_hook(Box::new(|info| console_error(&format!("vault-prover panicked: {info}")))));
    handle(&Page, request).0
}

/// The size of this module's linear memory, which only grows: its peak so far.
#[wasm_bindgen(js_name = memoryBytes)]
pub fn memory_bytes() -> f64 {
    let memory: js_sys::WebAssembly::Memory = wasm_bindgen::memory().unchecked_into();
    let buffer: js_sys::ArrayBuffer = memory.buffer().unchecked_into();
    buffer.byte_length() as f64
}
