use std::env;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=../src-tauri/icons/icon.ico");
    println!("cargo:rerun-if-changed=setup.manifest");

    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let icon_path = manifest_dir
        .parent()
        .unwrap()
        .join("src-tauri")
        .join("icons")
        .join("icon.ico");
    let app_manifest = manifest_dir.join("setup.manifest");

    let rc_path = out_dir.join("setup_res.rc");
    let res_obj = out_dir.join("setup_res.o");

    let icon_esc = icon_path.to_string_lossy().replace('\\', "\\\\");
    let mf_esc = app_manifest.to_string_lossy().replace('\\', "\\\\");
    let rc_content = format!(
        r#"1 ICON "{icon_esc}"
1 24 "{mf_esc}"
1 VERSIONINFO
FILEVERSION 0,2,0,0
PRODUCTVERSION 0,2,0,0
FILEFLAGSMASK 0x3fL
FILEFLAGS 0x0L
FILEOS 0x40004L
FILETYPE 0x1L
FILESUBTYPE 0x0L
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040904b0"
    BEGIN
      VALUE "CompanyName", "L-Shy-P"
      VALUE "FileDescription", "Killfield TAS Installer"
      VALUE "FileVersion", "0.2.0"
      VALUE "InternalName", "Killfield-TAS-Setup"
      VALUE "OriginalFilename", "Killfield TAS_0.2.0_x64-setup.exe"
      VALUE "ProductName", "Killfield TAS"
      VALUE "ProductVersion", "0.2.0"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x0409, 1200
  END
END
"#
    );
    fs::write(&rc_path, rc_content).expect("write rc file");

    let windres = ["x86_64-w64-mingw32-windres", "llvm-windres", "windres"]
        .into_iter()
        .find(|tool| Command::new(tool).arg("--version").output().is_ok());

    if let Some(tool) = windres {
        let status = Command::new(tool)
            .args([
                "-i",
                rc_path.to_str().unwrap(),
                "-o",
                res_obj.to_str().unwrap(),
                "-O",
                "coff",
            ])
            .status()
            .expect("invoke windres");
        assert!(status.success(), "windres failed");
        println!("cargo:rustc-link-arg={}", res_obj.display());
    }
}
