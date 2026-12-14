plugins {
    id("com.android.application") version "9.5.3"
}

android {
    namespace = "ai.dispatchlabs.wear"
    compileSdk = 37

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    defaultConfig {
        providers.gradleProperty("wearAbi").orNull?.let { ndk.abiFilters += it }
        minSdk = 33
        targetSdk = 37
        versionCode = 14
        versionName = "1.6.1"
    }
}

dependencies {
    implementation("androidx.wear.watchface:watchface-complications-data-source:1.3.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("io.github.webrtc-sdk:android:150.7871.10")
}
