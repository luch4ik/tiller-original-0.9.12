import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Secrets (helm token + signing passwords) live in a gitignored properties
// file so nothing sensitive lands in the manifest or the git history.
val secrets = Properties().apply {
    val f = rootProject.file("keystore/keystore.properties")
    require(f.exists()) { "Missing keystore/keystore.properties (token + signing secrets)" }
    f.inputStream().use { load(it) }
}

android {
    namespace = "online.luchik.tiller"
    compileSdk = 35

    defaultConfig {
        applicationId = "online.luchik.tiller"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "1.0"

        buildConfigField("String", "TILLER_URL", "\"${secrets.getProperty("tillerUrl", "https://tiller.example.invalid")}\"")
        buildConfigField("String", "TILLER_TOKEN", "\"${secrets.getProperty("tillerToken", "")}\"")
    }

    signingConfigs {
        create("release") {
            storeFile = rootProject.file(secrets.getProperty("storeFile"))
            storePassword = secrets.getProperty("storePassword")
            keyAlias = secrets.getProperty("keyAlias")
            keyPassword = secrets.getProperty("keyPassword")
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("release")
            // A thin WebView wrapper gains nothing from R8 and loses debuggability.
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
}
