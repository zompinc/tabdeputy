// The tabdeputy Android app: a foreground service running `tabdeputy serve` from
// the Rust library (built here with cargo-ndk), and a screen to start it and
// copy its codes. See docs/design.md.

plugins {
    id("com.android.application")
}

val repo: File = rootDir.parentFile

fun git(vararg args: String): String =
    providers.exec {
        commandLine("git", "-C", repo.path, *args)
        isIgnoreExitValue = true
    }.standardOutput.asText.get().trim()

// The same version as the binary and the extension: version.json's major and
// minor, then the number of commits since version.json last changed.
val base = Regex(""""version"\s*:\s*"(\d+)\.(\d+)""")
    .find(File(repo, "version.json").readText())!!
    .destructured
val major = base.component1().toInt()
val minor = base.component2().toInt()
val changed = git("log", "-1", "--format=%H", "--", "version.json")
val height = if (changed.isEmpty()) 0 else git("rev-list", "--count", "HEAD", "^$changed").toInt() + 1

// The NDK cargo-ndk builds the Rust library with; CI installs the same one.
val ndk = "30.0.16248370"
// arm64 for phones; x86_64 for the emulator. Play requires 64-bit libraries.
val rustAbis = listOf("arm64-v8a", "x86_64")
val rustLibs = layout.buildDirectory.dir("rustJniLibs")

android {
    namespace = "com.zomp.tabdeputy"
    compileSdk = 36
    ndkVersion = ndk

    defaultConfig {
        applicationId = "com.zomp.tabdeputy"
        // Firefox for Android needs Android 8.
        minSdk = 26
        targetSdk = 36
        versionCode = major * 10_000_000 + minor * 100_000 + height
        versionName = "$major.$minor.$height"
        // Where the app looks for newer releases. To test an update against
        // a local copy of a release: -Ptabdeputy.releases=http://127.0.0.1:<port>
        // with `adb reverse` (debug builds allow plain HTTP to it).
        val releases = providers.gradleProperty("tabdeputy.releases")
            .getOrElse("https://github.com/zompinc/tabdeputy/releases")
        buildConfigField("String", "RELEASES", "\"$releases\"")
    }

    // A release is signed when CI provides the key; otherwise only debug
    // builds can be installed.
    val keystore = System.getenv("TABDEPUTY_KEYSTORE")
    if (keystore != null) {
        signingConfigs.create("release") {
            storeFile = file(keystore)
            storePassword = System.getenv("TABDEPUTY_KEYSTORE_PASSWORD")
            keyAlias = System.getenv("TABDEPUTY_KEY_ALIAS")
            keyPassword = System.getenv("TABDEPUTY_KEY_PASSWORD")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    // Where the app comes from: the APK in a GitHub release updates itself
    // from the releases (src/github), the bundle for Play is updated by Play.
    flavorDimensions += "distribution"
    productFlavors {
        create("github") {
            dimension = "distribution"
            buildConfigField("boolean", "SELF_UPDATE", "true")
        }
        create("play") {
            dimension = "distribution"
            buildConfigField("boolean", "SELF_UPDATE", "false")
        }
    }

    buildTypes {
        // Installs beside the release app, so testing leaves it alone.
        debug {
            applicationIdSuffix = ".debug"
        }
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    sourceSets {
        getByName("main") {
            jniLibs.directories.add(rustLibs.get().asFile.path)
        }
    }
}

val cargoBuild = tasks.register<Exec>("cargoBuild") {
    description = "Builds libtabdeputy.so for each ABI with cargo-ndk."
    workingDir = repo
    val sdk = androidComponents.sdkComponents.sdkDirectory.get().asFile
    environment("ANDROID_NDK_HOME", File(sdk, "ndk/$ndk").path)
    commandLine(
        listOf("cargo", "ndk") +
            rustAbis.flatMap { listOf("-t", it) } +
            // rustc rather than build, so only this build makes a cdylib.
            listOf("-o", rustLibs.get().asFile.path, "rustc", "--lib", "--release", "--crate-type", "cdylib"),
    )
}

tasks.named("preBuild") {
    dependsOn(cargoBuild)
}
