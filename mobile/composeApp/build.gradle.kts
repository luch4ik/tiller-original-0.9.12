import org.jetbrains.compose.desktop.application.dsl.TargetFormat
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.multiplatform")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
    id("org.jetbrains.compose")
}

// Private native Android Auto host. Regular phone builds do not package the
// unsupported projection SDK or register its services.
val nativeAuto = providers.gradleProperty("tillerAndroidAuto").orNull == "true"

// QA only, never published: an ordinary activity that hosts the car UI (SheetHost.Car) so it
// runs on the tiller-car emulator. Only a head unit can host the real projection activity, and
// the DHU gets no video from Android Auto 18.1 (docs/ops/ANDROID-AUTO.md, "Emulator preview").
val carPreview = providers.gradleProperty("tillerCarPreview").orNull == "true"

kotlin {
    androidTarget {
        compilerOptions {
            jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
        }
    }
    jvm("desktop")

    listOf(iosArm64(), iosSimulatorArm64()).forEach { target ->
        target.binaries.framework {
            baseName = "ComposeApp"
            isStatic = true
        }
    }
    applyDefaultHierarchyTemplate()

    sourceSets {
        val commonMain by getting {
            dependencies {
                implementation(compose.runtime)
                implementation(compose.foundation)
                implementation(compose.material3)
                implementation(compose.ui)
                implementation(compose.components.resources)
                // Multiplatform BackHandler/PredictiveBackHandler (CMP 1.8+),
                // not re-exported by compose.ui — must be explicit.
                implementation("org.jetbrains.compose.ui:ui-backhandler:1.9.3")
                // Backdrop blur for the drawer's black glass (Compose has none of its own); 1.7.1 = Compose 1.9.3 / Kotlin 2.2.21.
                implementation("dev.chrisbanes.haze:haze:1.7.1")
                implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.10.2")
                implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
                implementation("io.ktor:ktor-client-core:3.3.3")
                // The bridge voice lanes speak raw WebSocket + PCM. Ktor's client is
                // multiplatform, so the transport lives in commonMain and is
                // exercised by desktopTest instead of being unverifiable iosMain code.
                implementation("io.ktor:ktor-client-websockets:3.3.3")
            }
        }
        val androidMain by getting {
            if (nativeAuto) kotlin.srcDir("src/autoMain/kotlin")
            if (carPreview) kotlin.srcDir("src/carPreview/kotlin")
            dependencies {
                if (nativeAuto) {
                    check(file("libs/auto/aauto.aar").isFile) {
                        "Run python3 scripts/fetch-auto-sdk.py from mobile before building with -PtillerAndroidAuto=true"
                    }
                    implementation(files("libs/auto/aauto.aar"))
                    implementation("androidx.fragment:fragment:1.8.9")
                }
                implementation("io.ktor:ktor-client-okhttp:3.3.3")
                implementation("androidx.activity:activity-compose:1.10.1")
                implementation("io.github.webrtc-sdk:android:150.7871.01")
                // NotificationCompat + ContextCompat for the away-alert service.
                implementation("androidx.core:core-ktx:1.15.0")
                // Daily digest: the scheduled foreground CoroutineWorker that
                // re-listens to the day's calls. Last 2.10.x; fine on SDK 36.
                implementation("androidx.work:work-runtime-ktx:2.10.5")
                // Compose-native Filament viewer for self-contained GLB and
                // embedded-data glTF transcript artifacts. 2.3.1 matches this
                // project's Kotlin 2.2.21 / Compose 1.9 line.
                implementation("io.github.sceneview:sceneview:2.3.1")
            }
        }
        val desktopMain by getting {
            dependencies {
                implementation(compose.desktop.currentOs)
                implementation("io.ktor:ktor-client-okhttp:3.3.3")
                implementation("org.jetbrains.kotlinx:kotlinx-coroutines-swing:1.10.2")
                // Embedded video with platform decoders; no external player window.
                val fxOs = when {
                    System.getProperty("os.name").startsWith("Mac") -> "mac"
                    System.getProperty("os.name").startsWith("Windows") -> "win"
                    else -> "linux"
                }
                val fxPlatform = fxOs + if (System.getProperty("os.arch") == "aarch64") "-aarch64" else ""
                listOf("base", "graphics", "controls", "media", "swing").forEach { module ->
                    implementation("org.openjfx:javafx-$module:21.0.8:$fxPlatform")
                }
            }
        }
        val desktopTest by getting {
            dependencies {
                implementation(kotlin("test"))
            }
        }
        val iosMain by getting {
            dependencies {
                implementation("io.ktor:ktor-client-darwin:3.3.3")
            }
        }
    }
}

android {
    namespace = "online.luchik.helm"
    compileSdk = 36

    if (nativeAuto) {
        listOf("debug", "release").forEach { variant ->
            sourceSets.getByName(variant).apply {
                manifest.srcFile("src/autoMain/AndroidManifest.xml")
                res.srcDir("src/autoMain/res")
            }
        }
    }

    if (carPreview) {
        check(!nativeAuto) { "-PtillerCarPreview hosts the car UI without the projection SDK: build it without -PtillerAndroidAuto" }
        check(providers.gradleProperty("tillerCandidate").orNull == "true") {
            "-PtillerCarPreview is a QA build: add -PtillerCandidate=true so it installs beside the real app and may reach a local mock helm"
        }
        sourceSets.getByName("debug").manifest.srcFile("src/carPreview/AndroidManifest.xml")
    }

    defaultConfig {
        // Side-by-side QA uses the exact client against an isolated server;
        // it must not overwrite the user's paired production installation.
        val candidate = providers.gradleProperty("tillerCandidate").orNull == "true"
        applicationId = if (candidate) providers.gradleProperty("tillerCandidateId").orNull ?: "online.luchik.helm.candidate" else "online.luchik.helm"
        manifestPlaceholders["tillerCleartext"] = candidate.toString()
        manifestPlaceholders["tillerLabel"] = if (candidate) "Tiller QA" else "Tiller"
        minSdk = 26
        targetSdk = 35
        // 29861771 is the published 0.9.2; an update must be strictly greater.
        versionCode = providers.gradleProperty("tillerVersionCode").orNull?.toInt() ?: 29861773
        versionName = providers.gradleProperty("tillerVersionName").orNull ?: "0.9.4"
    }

    // The release identity every installed copy was signed with; Android
    // refuses an update signed by anything else. It lives outside the repo
    // (owner-only, 0600): TILLER_SIGNING_DIR, else -PtillerSigningDir, else
    // ~/.config/tiller/signing. The old in-repo ../android/keystore is read
    // only while the new directory does not hold a keystore yet, so a build
    // made before the files move still signs with the same key.
    val signingDir = (System.getenv("TILLER_SIGNING_DIR")?.takeIf { it.isNotBlank() }
        ?: providers.gradleProperty("tillerSigningDir").orNull?.takeIf { it.isNotBlank() }
        ?: "${System.getProperty("user.home")}/.config/tiller/signing")
        .let { file(it) }
        .takeIf { it.resolve("tiller.jks").exists() }
        ?: rootProject.file("../android/keystore")
    val keys = Properties()
    val keyFile = signingDir.resolve("keystore.properties")
    if (keyFile.exists()) keyFile.inputStream().use(keys::load)

    signingConfigs {
        create("release") {
            storeFile = signingDir.resolve("tiller.jks")
            storePassword = keys.getProperty("storePassword", "")
            keyAlias = keys.getProperty("keyAlias", "tiller")
            keyPassword = keys.getProperty("keyPassword", "")
        }
    }

    buildTypes {
        release {
            // Google's Compose performance guidance is explicit that frame
            // numbers only mean anything on an R8-optimized release build.
            // Every gfxinfo figure recorded before this was measured against
            // an unoptimized APK. See mobile/SKILLS-RESEARCH-2026-09-03.md.
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

compose.resources {
    packageOfResClass = "online.luchik.helm.resources"
}

compose.desktop {
    application {
        mainClass = "online.luchik.helm.MainKt"
        // WM_CLASS override (DesktopHost) reaches into XToolkit; fractional
        // uiScale is computed at startup from the focused Hyprland monitor.
        jvmArgs += listOf(
            "--add-opens", "java.desktop/sun.awt.X11=ALL-UNNAMED",
            "-Dawt.useSystemAAFontSettings=on",
            "-Dswing.aatext=true",
        )
        nativeDistributions {
            targetFormats(TargetFormat.Deb)
            packageName = "tiller"
            packageVersion = "1.0.0"
            // java.prefs (migration), jdk.crypto/naming (OkHttp TLS) and the
            // rest are cheaper to include than to chase one at a time.
            includeAllModules = true
            linux {
                iconFile.set(project.file("src/desktopMain/resources/tiller.png"))
            }
        }
    }
}

// desktopTest exercises the real desktop Storage actual, which persists to
// $XDG_CONFIG_HOME/tiller-desktop/state.json — keep test writes out of the
// developer's own pairing file.
tasks.withType<Test>().configureEach {
    environment("XDG_CONFIG_HOME", layout.buildDirectory.dir("test-xdg").get().asFile.absolutePath)
}
