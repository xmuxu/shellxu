//! Keep authentication material out of profiles, command lines and child environments.
use std::{io, ptr};
use windows_sys::Win32::Security::Credentials::*;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}
fn name(id: &str) -> Vec<u16> {
    wide(&format!("ShellXu/GPUI/{id}"))
}
pub fn put(secret: &str, persistent: bool) -> io::Result<String> {
    let id = uuid::Uuid::new_v4().to_string();
    let mut target = name(&id);
    let mut bytes: Vec<u16> = secret.encode_utf16().collect();
    let cred = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: target.as_mut_ptr(),
        CredentialBlob: bytes.as_mut_ptr().cast(),
        CredentialBlobSize: (bytes.len() * 2) as u32,
        Persist: if persistent {
            CRED_PERSIST_LOCAL_MACHINE
        } else {
            CRED_PERSIST_SESSION
        },
        ..Default::default()
    };
    // All buffers stay alive through CredWriteW, which copies the blob.
    let ok = unsafe { CredWriteW(&cred, 0) };
    bytes.fill(0);
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(id)
    }
}
pub fn read(id: &str) -> io::Result<String> {
    let mut p = ptr::null_mut();
    if unsafe { CredReadW(name(id).as_ptr(), CRED_TYPE_GENERIC, 0, &mut p) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // CredRead allocates a single block. Copy before freeing it.
    unsafe {
        let size = (*p).CredentialBlobSize as usize;
        let mut data = vec![0u16; size / 2];
        if size >= 2 {
            ptr::copy_nonoverlapping(
                (*p).CredentialBlob,
                data.as_mut_ptr().cast(),
                data.len() * 2,
            );
        }
        CredFree(p.cast());
        let result = String::from_utf16_lossy(&data);
        data.fill(0);
        Ok(result)
    }
}
pub fn remove(id: &str) {
    unsafe {
        CredDeleteW(name(id).as_ptr(), CRED_TYPE_GENERIC, 0);
    }
}
#[cfg(test)]
pub struct Temporary(pub String);
#[cfg(test)]
impl Drop for Temporary {
    fn drop(&mut self) {
        remove(&self.0)
    }
}

// Windows DPAPI binds each environment to the signed-in Windows user.
pub fn environment(input: &[u8], protect: bool) -> io::Result<Vec<u8>> {
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
    let bytes = CRYPT_INTEGER_BLOB {
        cbData: input
            .len()
            .try_into()
            .map_err(|_| io::ErrorKind::InvalidData)?,
        pbData: input.as_ptr().cast_mut(),
    };
    let mut out = CRYPT_INTEGER_BLOB::default();
    // The input is read-only. DPAPI owns the output until LocalFree.
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &bytes,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &bytes,
                ptr::null_mut(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        let data = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData.cast());
        Ok(data)
    }
}

#[test]
fn temporary_secret_is_scoped() {
    let id = put("测试-password", false).unwrap();
    let guard = Temporary(id.clone());
    assert_eq!(read(&id).unwrap(), "测试-password");
    drop(guard);
    assert!(read(&id).is_err());
}
